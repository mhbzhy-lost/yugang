/**
 * eh_browse 工具包 —— E-Hentai / ExHentai 确定性窄接口。
 *
 * 走宿主直连的受控 HTTPS 闭环（`./eh-http.ts`，计划 B Task 2），与 `browser` 子代理 / 侧车单飞锁彻底解耦：
 * - Cookie 仅在宿主内存里从浏览器 profile 的 `storage-state.json` 按当前跳 URL 拼装，永不出宿主、绝不发给非 E-Hentai 域；
 * - https + 白名单主机 + DNS 预检 + 逐跳复核，全部在 eh-http.ts 内完成；
 * - 全部外部文本经 sanitizeExternalText 清洗后见模型；
 * - 跳过通用 withSeenLinkHarvest，仅对校验通过的 e-hentai / exhentai 网址显式 recordSeenLinks；
 * - 抓取的原图经魔数与占位图校验后落盘 `<MEDIA_ROOT>/eh/<ts>-<rand>.<ext>` 供 say_media 直发。
 * - `action="pack"`：一次调用沿阅读页 nextUrl 顺序抓最多 `EH_PACK_MAX_PAGES` 页原图，用零依赖 STORE 模式 ZIP
 *   （`./zip.ts`）打成单卷落盘 `<MEDIA_ROOT>/eh/<ts>-<rand>-<安全名>.zip|cbz`（体积护栏 `EH_PACK_MAX_BYTES`，
 *   第 2 页起每页前礼貌节流），供 `/eh` 经 outbox `file` 直发；中途出错 / 超限时把已抓到的前 k 页照常打包。
 *
 * 核心执行在导出的纯内核 execEhBrowseKernel（显式 scopeKey，不读 LiveDoc）：createEhBrowseTool 只负责从快照派生
 * 轮标识再调用它，异步子代理以 jobId 作 scopeKey 直接复用。
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { chatSandboxRoot, effectiveSandboxRoot, writeFileInRootNoFollow } from "../../channel/chat-sandbox.ts";
import { isAbortError, toAbortError } from "../../lib/abort.ts";
import { BROWSER_PROFILES_ROOT, MEDIA_ROOT } from "../../paths.ts";
import { recordSeenLinks } from "../../egress/seen-links.ts";
import { resolveXSearchProxy } from "../../external/x-search.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { EhHttpFetchError, ehHttpFetch, type EhHttpFetch } from "./eh-http.ts";
import {
  EH_CATEGORY_BITS,
  EH_TOPLIST_CODES,
  buildEhPopularUrl,
  buildEhSearchUrl,
  buildEhToplistUrl,
  detectImageExtFromBytes,
  isEhPlaceholderImage,
  parseEhGalleryHtml,
  parseEhGalleryUrl,
  parseEhReaderHtml,
  parseEhReaderUrl,
  parseEhSearchHtml,
  type EhCategory,
  type EhGalleryRef,
  type EhGalleryResult,
  type EhSearchItem,
  type EhSite,
  type EhToplistPeriod,
} from "./parser.ts";
import { buildStoreZip, estimateStoreZipSize, generateZipPassword, type StoreZipEntry } from "./zip.ts"; import { renderPromptMessage, renderTemplate, requireMessage } from "../../prompt/index.ts";

interface EhBrowseArgs {
  action: "search" | "popular" | "toplist" | "gallery" | "page" | "pack";
  site?: EhSite;
  query?: string;
  period?: EhToplistPeriod;
  minRating?: number;
  excludeCategories?: EhCategory[];
  next?: string;
  url?: string;
  page?: number;
  limit?: number;
  downloadCover?: boolean;
  /** 仅 pack：起始页码（1..2000，默认 1；url 为阅读页时默认从该页开始）。 */
  startPage?: number;
  /** 仅 pack：结束页码（可选；缺省抓到画廊末页或单次页数上限；不得小于 startPage）。 */
  endPage?: number;
  /** 仅 pack：可选安全文件名（清洗后以 .zip / .cbz 结尾；缺省 eh-<gid>-p<起始>-<结束>.zip）。 */
  filename?: string;
}

const MAX_QUERY_CHARS = 300;
/** 单 profile 登录态（与 browser-server 的 DEFAULT_PROFILE_DIRNAME / STORAGE_STATE_FILENAME 同源）。 */
const DEFAULT_PROFILE_DIRNAME = "default";
const STORAGE_STATE_FILENAME = "storage-state.json";
const HTML_FETCH_TIMEOUT_MS = 20_000;
const IMAGE_FETCH_TIMEOUT_MS = 25_000;

/** 单次 `pack` 最多抓的页数（突破 page 动作「一页一轮」的瓶颈，同时给站点留喘息）。 */
export const EH_PACK_MAX_PAGES = 40;
/** 单卷 ZIP 体积上限（低于 QQ 出口 32 MiB 留 2 MiB 余量）。 */
export const EH_PACK_MAX_BYTES = 30 * 1024 * 1024;
/** 第 2 页起每页前的礼貌节流（防 EX 频率风控）；第 1 页不等。 */
export const EH_PACK_DELAY_MS = 800;
/** 节流抖动上限（在 EH_PACK_DELAY_MS 基础上随机加 0..该值，避免机械等间隔）。 */
export const EH_PACK_DELAY_JITTER_MS = 250;
/** pack 成品文件名（含扩展名）最长字符数。 */
export const EH_PACK_FILENAME_MAX = 64;
const EH_PACK_EXT_RE = /\.(?:zip|cbz)$/i;

/** 守卫类拒绝码：URL / DNS / 跳转被 SSRF 守卫拦下，一律对外报 eh_browse_blocked。 */
const BLOCKED_CODES: ReadonlySet<string> = new Set([
  "invalid_url",
  "blocked_scheme",
  "blocked_credentials",
  "blocked_port",
  "blocked_host",
  "host_not_allowed",
  "dns_blocked",
  "redirect_blocked",
  "too_many_redirects",
]);
/** 传输类失败码：超时 / 断网 / 代理不可用 / DNS 解析失败。 */
const NETWORK_CODES: ReadonlySet<string> = new Set(["timeout", "network", "dns_lookup_failed"]);
/** 图片类失败码：非 2xx / 非图片 / 空体。 */
const IMAGE_BAD_CODES: ReadonlySet<string> = new Set(["upstream_http_error", "non_image_response", "empty_image_response"]);

/**
 * 抓取实现：宿主注入（测试桩）优先；缺省用 ehHttpFetch 本体，读单 profile 登录态、代理按 resolveXSearchProxy 模式。
 */
function resolveEhFetch(deps: ToolPackageDeps): EhHttpFetch {
  if (deps.ehFetch) return deps.ehFetch;
  const stateFilePath = join(BROWSER_PROFILES_ROOT, DEFAULT_PROFILE_DIRNAME, STORAGE_STATE_FILENAME);
  const proxyUrl = deps.xSearchProxy ?? resolveXSearchProxy();
  return (options) => ehHttpFetch({ stateFilePath, proxyUrl, ...options });
}

function cleanText(raw: string, maxChars: number): string {
  return sanitizeExternalText(raw, { maxLen: maxChars }).replace(/\s+/g, " ").trim();
}

function assertHtmlStatusOk(status: number, scene: string, messages: Record<string, string>): void {
  if (status < 200 || status >= 400) {
    throw new Error(renderPromptMessage(messages, "eh_browse_http_fail", { scene, status: String(status) }));
  }
}

function writeEhImage(mediaRoot: string, imageUrl: string, bytes: Buffer, messages: Record<string, string>): string {
  if (isEhPlaceholderImage(imageUrl, bytes)) {
    throw new Error(requireMessage(messages, "eh_browse_509"));
  }
  const ext = detectImageExtFromBytes(bytes);
  if (!ext) {
    throw new Error(requireMessage(messages, "eh_browse_image_bad"));
  }
  const fileName = `${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`;
  writeFileInRootNoFollow(mediaRoot, `eh/${fileName}`, bytes);
  return `eh/${fileName}`;
}

/** pack 成品落盘：`<mediaRoot>/eh/<ts>-<8hex>-<安全名>`（不跟随目录/目标软链，原子落盘），返回媒体根相对路径。 */
function writeEhPackFile(mediaRoot: string, safeFilename: string, bytes: Buffer): string {
  const fileName = `${Date.now()}-${randomBytes(4).toString("hex")}-${safeFilename}`;
  writeFileInRootNoFollow(mediaRoot, `eh/${fileName}`, bytes);
  return `eh/${fileName}`;
}

/** 可取消的 sleep：signal 已中止立即以 AbortError 拒绝，等待中被中止同样立即 reject（绝不拖到计时结束）。 */
function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toAbortError(signal.reason));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal?.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * pack 成品安全文件名：只保留 `[A-Za-z0-9._-]`、剥掉首尾的点 / 横杠、最长 `EH_PACK_FILENAME_MAX` 字符，
 * 确保以 `.zip` 或 `.cbz` 结尾（没给合法后缀按 `.zip`）；清洗后什么都不剩就回退 `eh-<gid>-p<起始>-<结束>.zip`。
 */
export function sanitizePackFilename(raw: string | undefined, gid: string, startPage: number, endPage: number): string {
  const fallback = `eh-${gid}-p${startPage}-${endPage}`;
  let ext = ".zip";
  let base = "";
  if (typeof raw === "string" && raw.length > 0) {
    let cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "");
    const extMatch = EH_PACK_EXT_RE.exec(cleaned);
    if (extMatch) {
      ext = extMatch[0].toLowerCase();
      cleaned = cleaned.slice(0, extMatch.index);
    }
    base = cleaned.replace(/^[.-]+/, "").replace(/[.-]+$/, "");
  }
  if (!base || !/[A-Za-z0-9]/.test(base)) base = fallback;
  const maxBase = EH_PACK_FILENAME_MAX - ext.length;
  if (base.length > maxBase) base = base.slice(0, maxBase).replace(/[.-]+$/, "");
  return `${base}${ext}`;
}

/**
 * 在画廊页（及其分页 `?p=N`）里定位第 `requestedPage` 页的阅读链接；找不到返回 `readerUrl: undefined`
 * （画廊被挡 / HTTP 非 2xx 照常抛错）。`page` 与 `pack` 共用。
 */
async function locateGalleryReaderUrl(
  ehFetch: EhHttpFetch,
  galleryRef: EhGalleryRef,
  requestedPage: number,
  signal: AbortSignal | undefined,
  messages: Record<string, string>,
): Promise<{ gallery: EhGalleryResult; readerUrl: string | undefined }> {
  const { html, status } = await fetchHtml(ehFetch, galleryRef.canonicalUrl, signal, messages);
  let gal = parseEhGalleryHtml(html, galleryRef.canonicalUrl, messages);
  if (gal.blocked) {
    throw new Error(renderPromptMessage(messages, "eh_browse_gallery_blocked", { status: String(status), blocked: gal.blocked }));
  }
  assertHtmlStatusOk(status, requireMessage(messages, "eh_browse_scene_open_gallery"), messages);
  let matched = gal.pageLinks.find((p) => p.page === requestedPage);
  if (!matched && gal.pageLinks.length > 0 && requestedPage > gal.pageLinks[gal.pageLinks.length - 1]!.page) {
    const perSlice = Math.max(1, gal.pageLinks.length);
    const sliceIdx = Math.floor((requestedPage - 1) / perSlice);
    const sliceUrl = `${galleryRef.canonicalUrl}?p=${sliceIdx}`;
    const { html: sliceHtml, status: sliceStatus } = await fetchHtml(ehFetch, sliceUrl, signal, messages);
    gal = parseEhGalleryHtml(sliceHtml, galleryRef.canonicalUrl, messages);
    if (gal.blocked) {
      throw new Error(renderPromptMessage(messages, "eh_browse_gallery_slice_blocked", { sliceStatus: String(sliceStatus), blocked: gal.blocked }));
    }
    assertHtmlStatusOk(sliceStatus, requireMessage(messages, "eh_browse_scene_open_gallery_slice"), messages);
    matched = gal.pageLinks.find((p) => p.page === requestedPage);
  }
  return { gallery: gal, readerUrl: matched?.url };
}

/** 把 eh-http 的领域错误映射为模型可读文案；宿主取消原样以 AbortError 上抛；其它错误透传。 */
function mapFetchError(err: unknown, messages: Record<string, string>): Error {
  if (err instanceof EhHttpFetchError) {
    if (err.code === "aborted") {
      return toAbortError(err);
    }
    if (BLOCKED_CODES.has(err.code)) {
      return new Error(requireMessage(messages, "eh_browse_blocked"));
    }
    if (NETWORK_CODES.has(err.code)) {
      return new Error(requireMessage(messages, "eh_browse_network"));
    }
    if (err.code === "response_too_large") {
      return new Error(requireMessage(messages, "eh_browse_too_large"));
    }
    if (IMAGE_BAD_CODES.has(err.code)) {
      return new Error(requireMessage(messages, "eh_browse_image_bad"));
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function fetchHtml(
  ehFetch: EhHttpFetch,
  url: string,
  signal: AbortSignal | undefined,
  messages: Record<string, string>,
): Promise<{ html: string; finalUrl: string; status: number }> {
  try {
    const res = await ehFetch({ url, mode: "html", timeoutMs: HTML_FETCH_TIMEOUT_MS, signal });
    return { html: res.html ?? "", finalUrl: res.finalUrl || url, status: res.status };
  } catch (err) {
    throw mapFetchError(err, messages);
  }
}

async function fetchImage(
  ehFetch: EhHttpFetch,
  url: string,
  signal: AbortSignal | undefined,
  messages: Record<string, string>,
): Promise<{ bytes: Buffer; finalUrl: string }> {
  try {
    const res = await ehFetch({ url, mode: "image", timeoutMs: IMAGE_FETCH_TIMEOUT_MS, signal });
    if (res.status < 200 || res.status >= 300 || !res.bytes || res.bytes.byteLength === 0) {
      throw new Error(requireMessage(messages, "eh_browse_image_bad"));
    }
    return { bytes: res.bytes, finalUrl: res.finalUrl || url };
  } catch (err) {
    throw mapFetchError(err, messages);
  }
}

export interface EhBrowseKernelInput {
  args: EhBrowseArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 抓取实现：缺省 resolveEhFetch(deps)（测试桩优先，否则 ehHttpFetch 本体 + 单 profile 登录态）。 */
  ehFetch?: EhHttpFetch;
  signal?: AbortSignal;
  /** 以下三项为内核级测试覆写（线上不传，缺省取 EH_PACK_* 常量）。 */
  /** pack 第 2 页起每页前的延迟毫秒（单测传 0 避免慢测试）。 */
  packDelayMs?: number;
  /** pack 单卷体积上限（字节）。 */
  packMaxBytes?: number;
  /** pack 单次最多抓页数。 */
  packMaxPages?: number;
}

function formatGalleryListLines(
  header: string,
  parsed: { totalResultsText?: string; nextCursor?: string; items: EhSearchItem[] },
  verifiedUrls: string[],
  includeNext: boolean, messages: Record<string, string>,
): string[] {
  const lines: string[] = [header];
  if (parsed.totalResultsText) {
    lines.push(renderPromptMessage(messages, "eh_browse_search_total", { total: cleanText(parsed.totalResultsText, 80) }));
  }
  if (parsed.items.length === 0) {
    lines.push(requireMessage(messages, "eh_browse_search_empty"));
  } else {
    for (let i = 0; i < parsed.items.length; i += 1) {
      const item = parsed.items[i]!;
      verifiedUrls.push(item.url);
      const meta = [
        item.rating !== undefined ? `★${item.rating}` : "",
        item.category ? cleanText(item.category, 30) : "",
        item.pages !== null ? `${item.pages}p` : "",
        item.uploader ? `by ${cleanText(item.uploader, 40)}` : "",
        item.posted ? cleanText(item.posted, 25) : "",
      ].filter(Boolean);
      const tagLine = item.tags.length > 0 ? ` | tags: ${item.tags.slice(0, 8).map((t) => cleanText(t, 40)).join(", ")}` : "";
      lines.push(
        `${i + 1}. ${cleanText(item.title, 140)} (${meta.join(" / ") || "gallery"})\n   url: ${item.url}${tagLine}`,
      );
    }
  }
  if (includeNext && parsed.nextCursor) {
    lines.push(renderPromptMessage(messages, "eh_browse_search_next", { next: parsed.nextCursor }));
  }
  return lines;
}

/**
 * 双站规范链接等价展开：仅对合法的 EH 画廊（/g/…）或阅读页（/s/…）链接返回
 * `[parsed.canonicalUrl, counterpartCanonicalUrl]`（exhentai.org ↔ e-hentai.org 同路径，
 * 绝不透传原始 query / port / hash）；其余链接原样返回 `[url]`。
 */
export function ehEquivalentUrls(url: string): string[] {
  const ref = parseEhGalleryUrl(url) ?? parseEhReaderUrl(url);
  if (!ref) return [url];
  const primary = ref.canonicalUrl;
  const alt = primary.startsWith("https://exhentai.org/")
    ? primary.replace("https://exhentai.org/", "https://e-hentai.org/")
    : primary.replace("https://e-hentai.org/", "https://exhentai.org/");
  return alt === primary ? [primary] : [primary, alt];
}

/**
 * eh_browse 纯内核：总开关、各 action、清洗与落盘、verifiedUrls 按 scope.round 登记
 * seen-links；全靠显式 scopeKey，不读 LiveDoc。
 */
export async function execEhBrowseKernel(
  { args, scope, deps, ehFetch: ehFetchOption, signal, packDelayMs, packMaxBytes, packMaxPages }: EhBrowseKernelInput,
): Promise<KernelTextOutput> {
  const messages = deps.prompts.messages;
  const convId = String(scope.conversationId);
  const chatKey = deps.chatKeyOf?.(convId) ?? deps.sessionScopeOf?.(convId)?.chatKey;
  const baseMediaRoot = deps.mediaRoot ?? MEDIA_ROOT;
  const mediaRoot =
    (chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, baseMediaRoot), chatKey) : undefined) ??
    baseMediaRoot;
  const ehFetch = ehFetchOption ?? resolveEhFetch(deps);
  const round = scope.round;
  if (deps.browserEnabled?.() === false) {
    throw new Error(requireMessage(messages, "eh_browse_disabled"));
  }

  if (args.action === "search") {
    const site: EhSite = args.site === "e-hentai" ? "e-hentai" : "exhentai";
    const query = typeof args.query === "string" ? args.query.trim().slice(0, MAX_QUERY_CHARS) : "";
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(20, Math.floor(args.limit)))
        : 10;
    const minRating =
      typeof args.minRating === "number" && Number.isInteger(args.minRating) && args.minRating >= 2 && args.minRating <= 5
        ? args.minRating
        : undefined;
    const excludeCategories = Array.isArray(args.excludeCategories)
      ? args.excludeCategories.filter((c): c is EhCategory => typeof c === "string" && c in EH_CATEGORY_BITS)
      : undefined;
    let next: string | undefined;
    if (args.next !== undefined && args.next !== "") {
      if (typeof args.next !== "string" || !/^\d{1,12}$/.test(args.next.trim())) {
        throw new Error(requireMessage(messages, "eh_browse_next_invalid"));
      }
      next = args.next.trim();
    }
    const targetUrl = buildEhSearchUrl(site, query, { minRating, excludeCategories, next });
    const { html, finalUrl, status } = await fetchHtml(ehFetch, targetUrl, signal, messages);
    const parsed = parseEhSearchHtml(html, limit, messages);
    if (parsed.blocked) {
      throw new Error(renderPromptMessage(messages, "eh_browse_search_blocked", { site, status: String(status), blocked: parsed.blocked }));
    }
    assertHtmlStatusOk(status, renderPromptMessage(messages, "eh_browse_scene_search", { site }), messages);

    const verifiedUrls: string[] = [finalUrl];
    const header = `[eh_browse search] site=${site} status=${status}${query ? ` query=${cleanText(query, 80)}` : requireMessage(messages, "eh_browse_search_home")}${minRating ? ` minRating=${minRating}` : ""}${excludeCategories?.length ? ` exclude=${excludeCategories.join(",")}` : ""}`;
    const lines = formatGalleryListLines(header, parsed, verifiedUrls, true, messages);
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "popular") {
    const site: EhSite = args.site === "e-hentai" ? "e-hentai" : "exhentai";
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(20, Math.floor(args.limit)))
        : 10;
    const targetUrl = buildEhPopularUrl(site);
    const { html, finalUrl, status } = await fetchHtml(ehFetch, targetUrl, signal, messages);
    const parsed = parseEhSearchHtml(html, limit, messages);
    if (parsed.blocked) {
      throw new Error(renderPromptMessage(messages, "eh_browse_popular_blocked", { site, status: String(status), blocked: parsed.blocked }));
    }
    assertHtmlStatusOk(status, renderPromptMessage(messages, "eh_browse_scene_popular", { site }), messages);

    const verifiedUrls: string[] = [finalUrl];
    const lines = formatGalleryListLines(`[eh_browse popular] site=${site} status=${status}`, parsed, verifiedUrls, false, messages);
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "toplist") {
    const period: EhToplistPeriod =
      typeof args.period === "string" && args.period in EH_TOPLIST_CODES
        ? (args.period as EhToplistPeriod)
        : "day";
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(20, Math.floor(args.limit)))
        : 10;
    const targetUrl = buildEhToplistUrl(period);
    const { html, finalUrl, status } = await fetchHtml(ehFetch, targetUrl, signal, messages);
    const parsed = parseEhSearchHtml(html, limit, messages);
    if (parsed.blocked) {
      throw new Error(renderPromptMessage(messages, "eh_browse_toplist_blocked", { status: String(status), blocked: parsed.blocked }));
    }
    assertHtmlStatusOk(status, requireMessage(messages, "eh_browse_scene_toplist"), messages);

    const verifiedUrls: string[] = [finalUrl];
    const lines = formatGalleryListLines(`[eh_browse toplist] period=${period} status=${status}`, parsed, verifiedUrls, false, messages);
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "gallery") {
    const ref = typeof args.url === "string" ? parseEhGalleryUrl(args.url) : null;
    if (!ref) {
      throw new Error(requireMessage(messages, "eh_browse_url_bad"));
    }
    const { html, status } = await fetchHtml(ehFetch, ref.canonicalUrl, signal, messages);
    const gal = parseEhGalleryHtml(html, ref.canonicalUrl, messages);
    if (gal.blocked) {
      throw new Error(renderPromptMessage(messages, "eh_browse_gallery_blocked", { status: String(status), blocked: gal.blocked }));
    }
    assertHtmlStatusOk(status, requireMessage(messages, "eh_browse_scene_open_gallery"), messages);

    let coverRelPath: string | undefined;
    if (args.downloadCover === true && gal.coverUrl) {
      const img = await fetchImage(ehFetch, gal.coverUrl, signal, messages);
      coverRelPath = writeEhImage(mediaRoot, gal.coverUrl, img.bytes, messages);
    }

    const verifiedUrls: string[] = [ref.canonicalUrl];
    const lines: string[] = [
      `[eh_browse gallery] ${cleanText(gal.title || `Gallery ${ref.gid}`, 180)}`,
      ...(gal.titleJpn ? [renderPromptMessage(messages, "eh_browse_jpn_title", { title: cleanText(gal.titleJpn, 180) })] : []),
      renderPromptMessage(messages, "eh_browse_link", { url: ref.canonicalUrl }),
      renderPromptMessage(messages, "eh_browse_info", { info: [
        gal.category ? cleanText(gal.category, 30) : "",  gal.fileSize ? cleanText(gal.fileSize, 30) : "",
        gal.pages !== null ? renderPromptMessage(messages, "eh_browse_pages", { pages: String(gal.pages) }) : "",
        gal.rating ? renderPromptMessage(messages, "eh_browse_rating", { rating: cleanText(gal.rating, 16) }) : "",
        gal.uploader ? renderPromptMessage(messages, "eh_browse_uploader", { uploader: cleanText(gal.uploader, 40) }) : "", gal.posted ? renderPromptMessage(messages, "eh_browse_posted", { posted: cleanText(gal.posted, 30) }) : "",
      ].filter(Boolean).join(" | ") }),
    ];

    const tagLines: string[] = [];
    for (const [ns, vals] of Object.entries(gal.tags)) {
      tagLines.push(`  - ${cleanText(ns, 24)}: ${vals.slice(0, 15).map((v) => cleanText(v, 40)).join(", ")}`);
    }
    if (tagLines.length > 0) {
      lines.push(renderPromptMessage(messages, "eh_browse_tags", { tags: tagLines.slice(0, 12).join("\n") }));
    }
    if (gal.pageLinks.length > 0) {
      const sample = gal.pageLinks.slice(0, 5);
      for (const pl of sample) verifiedUrls.push(pl.url);
      lines.push(renderPromptMessage(messages, "eh_browse_sample_pages", { links: sample.map((p) => `P${p.page}=${p.url}`).join(" ; ") }));
    }
    if (coverRelPath) {
      lines.push(renderPromptMessage(messages, "eh_browse_cover_saved", { path: coverRelPath }));
    }

    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "page") {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    const readerRef = parseEhReaderUrl(rawUrl);
    const galleryRef = readerRef ? null : parseEhGalleryUrl(rawUrl);
    if (!readerRef && !galleryRef) {
      throw new Error(requireMessage(messages, "eh_browse_url_bad"));
    }

    const verifiedUrls: string[] = [];
    let targetReaderUrl: string;
    let galleryTitle = "";

    if (readerRef) {
      targetReaderUrl = readerRef.canonicalUrl;
      verifiedUrls.push(readerRef.canonicalUrl);
    } else {
      const requestedPage =
        typeof args.page === "number" && Number.isFinite(args.page)
          ? Math.max(1, Math.min(2000, Math.floor(args.page)))
          : 1;
      verifiedUrls.push(galleryRef!.canonicalUrl);
      const located = await locateGalleryReaderUrl(ehFetch, galleryRef!, requestedPage, signal, messages);
      galleryTitle = located.gallery.title;
      const matched = located.readerUrl;
      if (!matched) {
        throw new Error(renderPromptMessage(messages, "eh_browse_page_missing", { page: String(requestedPage) }));
      }
      targetReaderUrl = matched;
      verifiedUrls.push(matched);
    }

    const { html: rHtml, status: rStatus } = await fetchHtml(ehFetch, targetReaderUrl, signal, messages);
    const reader = parseEhReaderHtml(rHtml, messages);
    if (reader.blocked) {
    throw new Error(renderPromptMessage(messages, "eh_browse_reader_blocked", { status: String(rStatus), blocked: reader.blocked }));
    }
    assertHtmlStatusOk(rStatus, requireMessage(messages, "eh_browse_scene_open_reader"), messages);
    if (reader.is509) {
      throw new Error(requireMessage(messages, "eh_browse_509"));
    }
    if (!reader.imageUrl) {
      throw new Error(requireMessage(messages, "eh_browse_image_bad"));
    }

    const img = await fetchImage(ehFetch, reader.imageUrl, signal, messages);
    const relPath = writeEhImage(mediaRoot, reader.imageUrl, img.bytes, messages);

    if (reader.nextUrl) {
      verifiedUrls.push(reader.nextUrl);
    }
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    const lines: string[] = [
      `[eh_browse page]${galleryTitle ? ` ${cleanText(galleryTitle, 140)}` : ""}`,
      renderPromptMessage(messages, "eh_browse_reader_url", { url: targetReaderUrl }),
      ...(reader.page !== undefined && reader.totalPages !== undefined
? [renderPromptMessage(messages, "eh_browse_page_of", { page: String(reader.page), total: String(reader.totalPages) })]
        : []),
      ...(reader.nextUrl ? [renderPromptMessage(messages, "eh_browse_next_page", { url: reader.nextUrl })] : []),
 renderPromptMessage(messages, "eh_browse_image_saved", { bytes: String(img.bytes.byteLength), path: relPath })
    ];
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "pack") {
    return execEhPack(args, {
      ehFetch,
      signal,
      messages,
      mediaRoot,
      round,
      delayMs: typeof packDelayMs === "number" && Number.isFinite(packDelayMs) ? packDelayMs : EH_PACK_DELAY_MS,
      maxBytes: typeof packMaxBytes === "number" && Number.isFinite(packMaxBytes) ? packMaxBytes : EH_PACK_MAX_BYTES,
      maxPages: typeof packMaxPages === "number" && Number.isFinite(packMaxPages) ? packMaxPages : EH_PACK_MAX_PAGES,
    });
  }

  throw new Error(requireMessage(messages, "eh_browse_action_bad"));
}

/** pack 停止原因：done = 抓到用户要的末页 / 画廊末页；pages_limit = 撞单次页数上限；size_limit = 单卷体积护栏；error = 中途出错（已抓页照常打包）。 */
type EhPackStopReason = "done" | "pages_limit" | "size_limit" | "error";

interface EhPackContext {
  readonly ehFetch: EhHttpFetch;
  readonly signal: AbortSignal | undefined;
  readonly messages: Record<string, string>;
  readonly mediaRoot: string;
  readonly round: string | undefined;
  /** 第 2 页起每页前的礼貌延迟（毫秒；≤ 0 不等，测试桩用）。 */
  readonly delayMs: number;
  /** 单卷 ZIP 体积上限（字节）。 */
  readonly maxBytes: number;
  /** 单次最多抓页数。 */
  readonly maxPages: number;
}

/**
 * `action="pack"`：一次调用沿阅读页 nextUrl 顺序抓页并打成单卷 STORE ZIP 落盘。
 *  - 起点：画廊链接（查画廊页 / 分页定位 startPage，顺便拿标题与总页数）或阅读页链接（直接从该页起）；
 *  - 终点：画廊总页数（若已知）、用户 endPage、startPage + maxPages - 1 三者最小值；
 *  - 体积护栏：每页入包前用 estimateStoreZipSize 精确预判，第 1 页就超限直接报错，之后某页装不下则以 size_limit 收口；
 *  - 中途异常：已装 ≥1 页后遇到非中止错误立即停手不重试，已抓页照常打包并报告停止原因与续抓起点；中止（signal / AbortError）
 *    直接上抛不落盘；第 1 页即失败也直接抛错；
 *  - seen-links 只登记画廊 / 起始 / 实际访问 / 续抓阅读页的规范链接（经 ehEquivalentUrls 展开双站），图片节点地址从不登记。
 */
async function execEhPack(args: EhBrowseArgs, ctx: EhPackContext): Promise<KernelTextOutput> {
  const { ehFetch, signal, messages, mediaRoot, round } = ctx;
  if (signal?.aborted) throw toAbortError(signal.reason);
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  const readerRef = parseEhReaderUrl(rawUrl);
  const galleryRef = readerRef ? null : parseEhGalleryUrl(rawUrl);
  if (!readerRef && !galleryRef) {
    throw new Error(requireMessage(messages, "eh_browse_url_bad"));
  }
  const gid = (readerRef ?? galleryRef)!.gid;
  const clampPage = (value: number): number => Math.max(1, Math.min(2000, Math.floor(value)));
  const startPageArg = typeof args.startPage === "number" && Number.isFinite(args.startPage) ? clampPage(args.startPage) : undefined;
  const startPage = startPageArg ?? readerRef?.page ?? 1;
  if (readerRef && startPageArg !== undefined && startPageArg !== readerRef.page) {
    // 阅读页链接里没有画廊 token，无法反查画廊分页定位别的页码：只能从该页起，要换起点请改传画廊链接
  throw new Error(renderPromptMessage(messages, "eh_browse_pack_start_from_reader", { readerPage: String(readerRef.page), startPage: String(startPageArg) }));
  }
  const endPage = typeof args.endPage === "number" && Number.isFinite(args.endPage) ? clampPage(args.endPage) : undefined;
  if (endPage !== undefined && endPage < startPage) {
  throw new Error(renderPromptMessage(messages, "eh_browse_pack_page_order", { endPage: String(endPage), startPage: String(startPage) }));
  }
  const maxPages = Math.max(1, Math.floor(ctx.maxPages));
  const maxBytes = Math.max(1, Math.floor(ctx.maxBytes));
  const delayMs = Math.max(0, ctx.delayMs);

  const verifiedUrls: string[] = [];
  let galleryTitle = "";
  let totalPages: number | undefined;
  let currentReaderUrl: string;
  /** 循环游标：当前正在处理的页码（中途出错时即续抓起点）。 */
  let cursorPage = startPage;
  if (readerRef) {
    currentReaderUrl = readerRef.canonicalUrl;
    verifiedUrls.push(readerRef.canonicalUrl);
  } else {
    verifiedUrls.push(galleryRef!.canonicalUrl);
    const located = await locateGalleryReaderUrl(ehFetch, galleryRef!, startPage, signal, messages);
    galleryTitle = located.gallery.title;
    totalPages = located.gallery.pages ?? undefined;
    if (!located.readerUrl) {
      throw new Error(renderPromptMessage(messages, "eh_browse_page_missing", { page: String(startPage) }));
    }
    currentReaderUrl = located.readerUrl;
    verifiedUrls.push(located.readerUrl);
  }

  const pageCap = startPage + maxPages - 1;
  let targetEndPage = Math.min(pageCap, endPage ?? pageCap, totalPages ?? pageCap);

  const entries: StoreZipEntry[] = [];
  const packedPages: number[] = [];
  let stopReason: EhPackStopReason = "done";
  let stopNote: string | undefined;
  let nextStartPage: number | undefined;
  let nextReaderUrl: string | undefined;
  let fetched = 0;

  while (true) {
    if (signal?.aborted) throw toAbortError(signal.reason);
    if (fetched >= maxPages) {
      // 硬保险：每轮要么装进一页要么收口，正常路径到不了这里（站点若反复吐回同一页也不会无限循环）
      stopNote = renderPromptMessage(messages, "eh_browse_pack_pages_limit", { maxPages: String(maxPages) });
      break;
    }
    if (fetched > 0 && delayMs > 0) {
      await sleepWithSignal(delayMs + Math.floor(Math.random() * (EH_PACK_DELAY_JITTER_MS + 1)), signal);
    }
    fetched += 1;
    try {
      const { html, status } = await fetchHtml(ehFetch, currentReaderUrl, signal, messages);
      const reader = parseEhReaderHtml(html, messages);
      if (reader.blocked) {
        throw new Error(renderPromptMessage(messages, "eh_browse_reader_blocked", { status: String(status), blocked: reader.blocked }));
      }
      assertHtmlStatusOk(status, requireMessage(messages, "eh_browse_scene_open_reader"), messages);
      if (reader.is509) {
        throw new Error(requireMessage(messages, "eh_browse_509"));
      }
      if (!reader.imageUrl) {
        throw new Error(requireMessage(messages, "eh_browse_image_bad"));
      }
      const actualPage = reader.page ?? parseEhReaderUrl(currentReaderUrl)?.page ?? cursorPage;
      cursorPage = actualPage;
      if (reader.totalPages !== undefined) {
        totalPages = reader.totalPages;
        targetEndPage = Math.min(targetEndPage, reader.totalPages);
      }
      // 下一页链接只在同画廊、页码递增且与当前地址不同时才信
      const nextRef = reader.nextUrl ? parseEhReaderUrl(reader.nextUrl) : null;
      const validNext =
        nextRef && nextRef.gid === gid && nextRef.page > actualPage && nextRef.canonicalUrl !== currentReaderUrl ? nextRef : null;

      const img = await fetchImage(ehFetch, reader.imageUrl, signal, messages);
      if (isEhPlaceholderImage(reader.imageUrl, img.bytes)) {
        throw new Error(requireMessage(messages, "eh_browse_509"));
      }
      const ext = detectImageExtFromBytes(img.bytes);
      if (!ext) {
        throw new Error(requireMessage(messages, "eh_browse_image_bad"));
      }
      const entryName = `${String(actualPage).padStart(4, "0")}.${ext}`;

      // 体积护栏：入包前按 Local File Header + 12B 加密头 + 数据 + Central Directory + EOCD 精确预判
      const projected = estimateStoreZipSize([
        ...entries.map((entry) => ({ name: entry.name, byteLength: entry.data.byteLength })),
        { name: entryName, byteLength: img.bytes.byteLength },
      ], { encrypted: true });
      if (projected > maxBytes) {
        if (entries.length === 0) {
        throw new Error(renderPromptMessage(messages, "eh_browse_pack_page_too_large", { page: String(actualPage), bytes: String(img.bytes.byteLength), limit: String(maxBytes) }));
        }
        stopReason = "size_limit";
        nextStartPage = actualPage;
        nextReaderUrl = currentReaderUrl;
        break;
      }
      entries.push({ name: entryName, data: img.bytes });
      packedPages.push(actualPage);

      // 推进：优先沿阅读页 nextUrl；缺失就翻画廊分页定位下一页；都没有则正常结束
      if (actualPage >= targetEndPage) {
        const morePages = totalPages === undefined || actualPage < totalPages;
        const cappedByPages = endPage === undefined || targetEndPage < endPage;
        if (morePages && cappedByPages) {
          stopReason = "pages_limit";
          nextStartPage = actualPage + 1;
          nextReaderUrl = validNext?.canonicalUrl;
        }
        break;
      }
      cursorPage = actualPage + 1;
      if (validNext) {
        currentReaderUrl = validNext.canonicalUrl;
        cursorPage = validNext.page;
      } else if (galleryRef) {
        const located = await locateGalleryReaderUrl(ehFetch, galleryRef, actualPage + 1, signal, messages);
        if (!located.readerUrl) {
 stopNote = renderPromptMessage(messages, "eh_browse_pack_no_next", { page: String(actualPage + 1) });
          break;
        }
        currentReaderUrl = located.readerUrl;
      } else {
        stopNote = requireMessage(messages, "eh_browse_pack_no_next_no_gallery");
        break;
      }
      verifiedUrls.push(currentReaderUrl);
    } catch (err) {
      if (isAbortError(err, signal)) throw toAbortError(err);
      // 第 1 页就失败：没有可交付的东西，直接抛错；之后失败：已抓到的前 k 页照常打包，不浪费已消耗的配额
      if (entries.length === 0) throw err;
      stopReason = "error";
      stopNote = renderPromptMessage(messages, "eh_browse_pack_stopped", { reason: cleanText(err instanceof Error ? err.message : String(err), 200) });
      nextStartPage = cursorPage;
      // 只有当前阅读页就是出错的那一页时才能当续抓入口；若是在翻画廊分页时出错，当前阅读页已装包、不能指回去
      nextReaderUrl = parseEhReaderUrl(currentReaderUrl)?.page === cursorPage ? currentReaderUrl : undefined;
      break;
    }
  }

  const firstPage = packedPages[0];
  const lastPage = packedPages[packedPages.length - 1];
  if (firstPage === undefined || lastPage === undefined) {
    throw new Error(requireMessage(messages, "eh_browse_image_bad"));
  }
  const safeFilename = sanitizePackFilename(args.filename, gid, firstPage, lastPage);
  const password = generateZipPassword();
  const zip = buildStoreZip(entries, { password });
  const relPath = writeEhPackFile(mediaRoot, safeFilename, zip);
  if (nextReaderUrl && !verifiedUrls.includes(nextReaderUrl)) verifiedUrls.push(nextReaderUrl);
  if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));

  const mb = (zip.byteLength / (1024 * 1024)).toFixed(2);
  const innerNames = firstPage === lastPage ? entries[0]!.name : `${entries[0]!.name} … ${entries[entries.length - 1]!.name}`;
  const lines: string[] = [
    `[eh_browse pack] ${cleanText(galleryTitle || `Gallery ${gid}`, 180)}`,
    renderPromptMessage(messages, "eh_browse_pack_done", { first: String(firstPage), last: String(lastPage), count: String(entries.length), total: totalPages !== undefined ? renderPromptMessage(messages, "eh_browse_pack_total_pages", { total: String(totalPages) }) : "" }),
    renderPromptMessage(messages, "eh_browse_pack_file", { filename: safeFilename, bytes: String(zip.byteLength), mb, names: innerNames }),
    renderPromptMessage(messages, "eh_browse_pack_password", { password: String(password) }),
    // 路径独占一行且标签紧贴冒号：子代理整行抄进结论时，/eh 出口的 INTERNAL_PATH_LINE_RE 能把整行干净剥掉
    renderPromptMessage(messages, "eh_browse_pack_path", { path: relPath }),
  ];
  if (stopReason === "pages_limit") {
    lines.push(renderPromptMessage(messages, "eh_browse_pack_pages_capped", { maxPages: String(maxPages) }));
  } else if (stopReason === "size_limit") {
    lines.push(renderPromptMessage(messages, "eh_browse_pack_size_capped", { page: String(nextStartPage), limit: String(maxBytes) }));
  } else if (stopNote) {
    lines.push(stopReason === "error" ? stopNote : renderPromptMessage(messages, "eh_browse_pack_note", { note: stopNote }));
  }
  if (nextStartPage !== undefined) {
    lines.push(
      renderPromptMessage(messages, "eh_browse_pack_resume", { url: galleryRef?.canonicalUrl ?? requireMessage(messages, "eh_browse_pack_same_gallery"), startPage: String(nextStartPage) }),
    );
    if (nextReaderUrl) lines.push(renderPromptMessage(messages, "eh_browse_next_reader_link", { url: nextReaderUrl }));
  }
  return { output: [{ type: "text", text: lines.join("\n") }] };
}

export function createEhBrowseTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<EhBrowseArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一套 seen-links 登记口径
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      return execEhBrowseKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        signal: (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal,
      });
    },
  });
}
