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
import { isEhDomainUrl } from "../subagents/eh/url.ts";
import type { SubagentInlineImage, SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import { isLookDisabled, LOOK_INLINE_RAW_FALLBACK_MAX_BYTES, readLookImage } from "../tools/look/tool.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import { loadDefaultMessages, renderPromptMessage, requireMessage } from "../prompt/index.ts";
import { withSubagentMessagesTable } from "../tools/subagent-messages.ts";
import type { AgentToolSpec } from "../prompt/index.ts";
import { workerToolSpec } from "./specs.ts";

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

function parseRegionArg(raw: unknown, messages: Readonly<Record<string, string>>): DeepSeekImageRegion | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(requireMessage(messages, "worker_image_region_object"));
  }
  const r = raw as Record<string, unknown>;
  const numOrUndef = (k: string): number | undefined => {
    const v = r[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(renderPromptMessage(messages, "worker_image_region_range", { k }));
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
    throw new Error(requireMessage(messages, "worker_image_region_bounds"));
  }
  if (!(hiX > loX) || !(hiY > loY)) {
    throw new Error(requireMessage(messages, "worker_image_region_order"));
  }
  return region;
}

/** 图片搜索结果文案（prefixes / 标签）唯一来自 prompt/messages/subagents.jsonc；缩进与拼接留在代码。 */
function formatImageSearchResults(items: readonly DeepSeekImageSearchItem[], messages: Readonly<Record<string, string>> | undefined): string {
  if (items.length === 0) return requireMessage(messages, "worker_image_search_empty");
  return items
    .map((item, idx) => {
      const title = cleanSearchText(item.rawTitle, 80) || requireMessage(messages, "worker_image_search_untitled");
      const site = item.siteName ? ` ${renderPromptMessage(messages, "worker_image_search_site", { site: cleanSearchText(item.siteName, 32) })}` : "";
      const score = item.rerankScore !== undefined ? ` ${renderPromptMessage(messages, "worker_image_search_score", { score: item.rerankScore.toFixed(2) })}` : "";
      const lines = [`${idx + 1}. ${title}${site}${score}`, `   ${renderPromptMessage(messages, "worker_image_search_source_page", { url: item.url })}`];
      const directUrl = item.image.url ?? item.image.originUrl;
      if (directUrl) lines.push(`   ${renderPromptMessage(messages, "worker_image_search_direct_url", { url: directUrl })}`);
      if (item.image.originUrl && item.image.originUrl !== directUrl) {
        lines.push(`   ${renderPromptMessage(messages, "worker_image_search_origin_url", { url: item.image.originUrl })}`);
      }
      if (item.image.thumbnailUrl && item.image.thumbnailUrl !== directUrl) {
        lines.push(`   ${renderPromptMessage(messages, "worker_image_search_thumbnail", { url: item.image.thumbnailUrl })}`);
      }
      const alt = cleanSearchText(item.image.imageAlt, 120);
      if (alt) lines.push(`   ${renderPromptMessage(messages, "worker_image_search_alt", { alt })}`);
      const brief = cleanSearchText(item.rawSummary, 160) || cleanSearchText(item.rawSnippet, 160);
      if (brief) lines.push(`   ${renderPromptMessage(messages, "worker_image_search_brief", { brief })}`);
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
  /** Worker 专属工具 Schema（agents/worker/tools.json）；缺省读 AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
  /** 测试注入点；缺省调用 deepseekImageSearch。 */
  readonly searchImage?: (opts: DeepSeekImageSearchOptions) => Promise<DeepSeekImageSearchItem[]>;
}

export function createWorkerImageSearchTool(opts: WorkerImageSearchToolOptions): SubagentTool {
  const maxBytes = opts.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const searchFn = opts.searchImage ?? deepseekImageSearch;
  const messages = withSubagentMessagesTable({ ...loadDefaultMessages(), ...(opts.messages ?? {}) });
  const lookMessages = messages;
  const spec = workerToolSpec(opts.specs, "image_search");

  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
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
        region = parseRegionArg(args.region, messages);
      } catch (err) {
        return { isError: true, text: err instanceof Error ? err.message : String(err) };
      }

      if (mode === "text_to_image") {
        if (!rawQuery) return { isError: true, text: requireMessage(messages, "worker_image_t2i_query_required") };
        if (rawRef || rawImageUrl) {
          return { isError: true, text: requireMessage(messages, "worker_image_t2i_no_ref") };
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
            text: formatImageSearchResults(items, messages),
            ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
          };
        } catch (err) {
          if (err instanceof SearchResponseError) {
            return { isError: true, text: renderPromptMessage(messages, "worker_image_search_failed", { error: err.message }) };
          }
          return { isError: true, text: renderPromptMessage(messages, "worker_image_search_error", { error: err instanceof Error ? err.message : String(err) }) };
        }
      }

      // image_to_image
      if ((rawRef && rawImageUrl) || (!rawRef && !rawImageUrl)) {
        return { isError: true, text: requireMessage(messages, "worker_image_i2i_one_of") };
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
          return { isError: true, text: renderPromptMessage(messages, "worker_image_local_unreadable", { reason: target.reason, ref: rawRef }) };
        }
        try {
          const { bytes } = readLookImage(target.root, target.full, rawRef, maxBytes, lookMessages, false);
          imageInput = {
            base64: bytes.toString("base64"),
            ...(region ? { region } : {}),
          };
        } catch (err) {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_local_read_error", { error: err instanceof Error ? err.message : String(err) }) };
        }
      } else {
        const checked = validateBrowserUrl(rawImageUrl);
        if (!checked.ok) {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_url_blocked", { reason: checked.reason }) };
        }
        if (isEhDomainUrl(checked.url)) {
          return { isError: true, text: requireMessage(messages, "worker_image_eh_use_browse") };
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
          text: formatImageSearchResults(items, messages),
          ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
        };
      } catch (err) {
        if (err instanceof SearchResponseError) {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_i2i_failed", { error: err.message }) };
        }
        return { isError: true, text: renderPromptMessage(messages, "worker_image_i2i_error", { error: err instanceof Error ? err.message : String(err) }) };
      }
    },
  };
}

export interface WorkerFetchImageToolOptions {
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly chatKey?: string;
  readonly maxBytes?: number;
  /** Worker 专属工具 Schema（agents/worker/tools.json）；缺省读 AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
  /** 测试注入点；缺省调用 fetchPublicImage。 */
  readonly fetchImage?: (opts: FetchPublicImageOptions) => Promise<FetchPublicImageResult>;
  readonly messages?: Readonly<Record<string, string>>;
}

export function createWorkerFetchImageTool(opts: WorkerFetchImageToolOptions): SubagentTool {
  const fetchFn = opts.fetchImage ?? fetchPublicImage;
  const messages = withSubagentMessagesTable({ ...loadDefaultMessages(), ...(opts.messages ?? {}) });

  const spec = workerToolSpec(opts.specs, "fetch_image");
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    async execute(args, ctx): Promise<SubagentToolResult> {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) return { isError: true, text: requireMessage(messages, "worker_image_download_url_required") };
      const filenameHint = typeof args.filename === "string" ? args.filename.trim() : undefined;

      const mediaRootResolved = resolve(opts.mediaRoot);
      const chatRoot = opts.chatKey
        ? chatSandboxRoot(effectiveSandboxRoot(opts.sandboxRoot, mediaRootResolved), opts.chatKey)
        : undefined;
      if (opts.chatKey && !chatRoot) {
        return { isError: true, text: requireMessage(messages, "worker_image_no_sandbox") };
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
          text: renderPromptMessage(messages, "worker_image_downloaded", { path: res.relPath, kb, ext: res.ext, relPath: res.relPath }),
          mediaPaths: [res.relPath],
        };
      } catch (err) {
        if (err instanceof ImageFetchError) {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_download_failed", { code: err.code, error: err.message }) };
        }
        return { isError: true, text: renderPromptMessage(messages, "worker_image_download_error", { error: err instanceof Error ? err.message : String(err) }) };
      }
    },
  };
}

export interface WorkerLookToolOptions {
  readonly deps: ToolPackageDeps;
  /** Worker 专属 look Schema（agents/worker/tools.json，仅 ref）；缺省读 AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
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
  const messages = withSubagentMessagesTable({ ...loadDefaultMessages(), ...deps.prompts.messages, ...(opts.messages ?? {}) }) as Record<string, string>;
  const describeFn = opts.describe ?? describeImage;
  const disabledFn = opts.lookDisabled ?? isLookDisabled;

  const spec = workerToolSpec(opts.specs, "look");
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    async execute(args, ctx): Promise<SubagentToolResult> {
      if (disabledFn()) {
        return { isError: true, text: requireMessage(messages, "look_cmd_off") };
      }
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      if (!ref) return { isError: true, text: requireMessage(messages, "worker_image_look_ref_required") };

      const chatKey = opts.chatKey ?? deps.chatKeyOf?.(conversationId) ?? deps.sessionScopeOf?.(conversationId)?.chatKey;
      const target = resolveReadableImageRef({
        ref,
        mediaRoot: deps.mediaRoot,
        sandboxRoot: deps.sandboxRoot,
        chatKey,
        allowInbox: opts.isMaster === true,
      });
      if (!target.ok) {
        return { isError: true, text: renderPromptMessage(messages, "worker_image_look_failed", { reason: target.reason, ref }) };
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
      const direct = ctx.supportsImage === true;
      if (mime === "image/gif") {
        const plan = await extractGifFramesAsync(real, 4, { shrink: shrinkForModelAsync, signal: ctx.signal }).catch(() => null);
        if (plan && plan.frames.length > 0) {
          if (direct) {
            const frames = plan.frames.slice(0, 4).map((data): SubagentInlineImage => ({ data, mimeType: "image/jpeg" }));
            return {
              text: renderPromptMessage(messages, "look_direct_gif", { ref, count: String(frames.length) }),
              images: frames,
            };
          }
          b64 = plan.frames[0]!;
          sendMime = "image/jpeg";
        } else if (bytes.byteLength <= LOOK_INLINE_RAW_FALLBACK_MAX_BYTES) {
          if (direct) {
            return {
              text: renderPromptMessage(messages, "look_direct", { ref }),
              images: [{ data: bytes.toString("base64"), mimeType: mime }],
            };
          }
          b64 = bytes.toString("base64");
          sendMime = mime;
        } else {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_gif_too_large", { ref }) };
        }
      } else {
        const shrunk = await shrinkForModelAsync({ file: real, signal: ctx.signal });
        if (shrunk.ok) {
          b64 = shrunk.buffer.toString("base64");
          sendMime = shrunk.mimeType;
        } else if (shrunk.reason !== "too_large" && bytes.byteLength <= LOOK_INLINE_RAW_FALLBACK_MAX_BYTES) {
          b64 = bytes.toString("base64");
          sendMime = mime;
        } else {
          return { isError: true, text: renderPromptMessage(messages, "worker_image_preprocess_failed", { reason: shrunk.reason, ref }) };
        }
        if (direct) {
          return {
            text: renderPromptMessage(messages, "look_direct", { ref }),
            images: [{ data: b64, mimeType: sendMime }],
          };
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
          text: isDescribeFiltered(res) ? requireMessage(messages, "worker_image_describe_filtered") : requireMessage(messages, "worker_image_describe_failed"),
        };
      }
      const clean = neutralizeSpoofedHostTags(sanitizeExternalText(res.text, { maxLen: WORKER_LOOK_TEXT_MAX }));
      return { text: clean || requireMessage(messages, "worker_image_describe_empty") };
    },
  };
}
