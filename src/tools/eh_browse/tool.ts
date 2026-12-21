/**
 * eh_browse 工具包 —— E-Hentai / ExHentai 确定性窄接口。
 *
 * 走宿主直连的受控 HTTPS 闭环（`./eh-http.ts`，计划 B Task 2），与 `browser` 子代理 / 侧车单飞锁彻底解耦：
 * - Cookie 仅在宿主内存里从浏览器 profile 的 `storage-state.json` 按当前跳 URL 拼装，永不出宿主、绝不发给非 E-Hentai 域；
 * - https + 白名单主机 + DNS 预检 + 逐跳复核，全部在 eh-http.ts 内完成；
 * - 全部外部文本经 sanitizeExternalText 清洗后见模型；
 * - 跳过通用 withSeenLinkHarvest，仅对校验通过的 e-hentai / exhentai 网址显式 recordSeenLinks；
 * - 抓取的原图经魔数与占位图校验后落盘 `<MEDIA_ROOT>/eh/<ts>-<rand>.<ext>` 供 say_media 直发。
 *
 * 核心执行在导出的纯内核 execEhBrowseKernel（显式 scopeKey，不读 LiveDoc）：createEhBrowseTool 只负责从快照派生
 * 轮标识再调用它，异步子代理以 jobId 作 scopeKey 直接复用。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { toAbortError } from "../../lib/abort.ts";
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
  type EhSearchItem,
  type EhSite,
  type EhToplistPeriod,
} from "./parser.ts";

interface EhBrowseArgs {
  action: "search" | "popular" | "toplist" | "gallery" | "page";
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
}

const MAX_QUERY_CHARS = 300;
/** 单 profile 登录态（与 browser-server 的 DEFAULT_PROFILE_DIRNAME / STORAGE_STATE_FILENAME 同源）。 */
const DEFAULT_PROFILE_DIRNAME = "default";
const STORAGE_STATE_FILENAME = "storage-state.json";
const HTML_FETCH_TIMEOUT_MS = 20_000;
const IMAGE_FETCH_TIMEOUT_MS = 25_000;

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

function assertHtmlStatusOk(status: number, scene: string): void {
  if (status < 200 || status >= 400) {
    throw new Error(`${scene}失败（上游 HTTP ${status}，可能遇到风控、限流或页面不存在）`);
  }
}

function writeEhImage(mediaRoot: string, imageUrl: string, bytes: Buffer, messages: Record<string, string>): string {
  if (isEhPlaceholderImage(imageUrl, bytes)) {
    throw new Error(messages["eh_browse_509"] ?? "站点返回 509 限流或占位图");
  }
  const ext = detectImageExtFromBytes(bytes);
  if (!ext) {
    throw new Error(messages["eh_browse_image_bad"] ?? "未能拉取到有效图片文件");
  }
  const ehDir = join(mediaRoot, "eh");
  mkdirSync(ehDir, { recursive: true });
  const fileName = `${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`;
  writeFileSync(join(ehDir, fileName), bytes, { flag: "wx" });
  return `eh/${fileName}`;
}

/** 把 eh-http 的领域错误映射为模型可读文案；宿主取消原样以 AbortError 上抛；其它错误透传。 */
function mapFetchError(err: unknown, messages: Record<string, string>): Error {
  if (err instanceof EhHttpFetchError) {
    if (err.code === "aborted") {
      return toAbortError(err);
    }
    if (BLOCKED_CODES.has(err.code)) {
      return new Error(messages["eh_browse_blocked"] ?? "目标网址被安全守卫拦截，已拒绝访问");
    }
    if (NETWORK_CODES.has(err.code)) {
      return new Error(messages["eh_browse_network"] ?? "访问 e-hentai / exhentai 超时或网络错误");
    }
    if (err.code === "response_too_large") {
      return new Error(messages["eh_browse_too_large"] ?? "上游响应超过大小上限");
    }
    if (IMAGE_BAD_CODES.has(err.code)) {
      return new Error(messages["eh_browse_image_bad"] ?? "未能拉取到有效图片文件");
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
      throw new Error(messages["eh_browse_image_bad"] ?? "未能拉取到有效图片文件");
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
}

function formatGalleryListLines(
  header: string,
  parsed: { totalResultsText?: string; nextCursor?: string; items: EhSearchItem[] },
  verifiedUrls: string[],
  includeNext: boolean,
): string[] {
  const lines: string[] = [header];
  if (parsed.totalResultsText) {
    lines.push(`统计：${cleanText(parsed.totalResultsText, 80)}`);
  }
  if (parsed.items.length === 0) {
    lines.push("未找到匹配的画廊条目。");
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
    lines.push(`下一页游标：next=${parsed.nextCursor}`);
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
export async function execEhBrowseKernel({ args, scope, deps, ehFetch: ehFetchOption, signal }: EhBrowseKernelInput): Promise<KernelTextOutput> {
  const messages = deps.prompts.messages;
  const mediaRoot = deps.mediaRoot ?? MEDIA_ROOT;
  const ehFetch = ehFetchOption ?? resolveEhFetch(deps);
  const round = scope.round;
  if (deps.browserEnabled?.() === false) {
    throw new Error(messages["eh_browse_disabled"] ?? "隔离浏览器总开关已关闭");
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
        throw new Error("非法 next 游标：必须是 1–12 位纯数字 gid");
      }
      next = args.next.trim();
    }
    const targetUrl = buildEhSearchUrl(site, query, { minRating, excludeCategories, next });
    const { html, finalUrl, status } = await fetchHtml(ehFetch, targetUrl, signal, messages);
    const parsed = parseEhSearchHtml(html, limit);
    if (parsed.blocked) {
      throw new Error(`访问 ${site} 受阻（HTTP ${status}）：${parsed.blocked}`);
    }
    assertHtmlStatusOk(status, `访问 ${site}`);

    const verifiedUrls: string[] = [finalUrl];
    const header = `[eh_browse search] site=${site} status=${status}${query ? ` query=${cleanText(query, 80)}` : " (首页)"}${minRating ? ` minRating=${minRating}` : ""}${excludeCategories?.length ? ` exclude=${excludeCategories.join(",")}` : ""}`;
    const lines = formatGalleryListLines(header, parsed, verifiedUrls, true);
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
    const parsed = parseEhSearchHtml(html, limit);
    if (parsed.blocked) {
      throw new Error(`访问 ${site} 热门榜受阻（HTTP ${status}）：${parsed.blocked}`);
    }
    assertHtmlStatusOk(status, `访问 ${site} 热门榜`);

    const verifiedUrls: string[] = [finalUrl];
    const lines = formatGalleryListLines(`[eh_browse popular] site=${site} status=${status}`, parsed, verifiedUrls, false);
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
    const parsed = parseEhSearchHtml(html, limit);
    if (parsed.blocked) {
      throw new Error(`访问 e-hentai 排行榜受阻（HTTP ${status}）：${parsed.blocked}`);
    }
    assertHtmlStatusOk(status, "访问 e-hentai 排行榜");

    const verifiedUrls: string[] = [finalUrl];
    const lines = formatGalleryListLines(`[eh_browse toplist] period=${period} status=${status}`, parsed, verifiedUrls, false);
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "gallery") {
    const ref = typeof args.url === "string" ? parseEhGalleryUrl(args.url) : null;
    if (!ref) {
      throw new Error(messages["eh_browse_url_bad"] ?? "请提供合法的画廊链接");
    }
    const { html, status } = await fetchHtml(ehFetch, ref.canonicalUrl, signal, messages);
    const gal = parseEhGalleryHtml(html, ref.canonicalUrl);
    if (gal.blocked) {
      throw new Error(`打开画廊受阻（HTTP ${status}）：${gal.blocked}`);
    }
    assertHtmlStatusOk(status, "打开画廊");

    let coverRelPath: string | undefined;
    if (args.downloadCover === true && gal.coverUrl) {
      const img = await fetchImage(ehFetch, gal.coverUrl, signal, messages);
      coverRelPath = writeEhImage(mediaRoot, gal.coverUrl, img.bytes, messages);
    }

    const verifiedUrls: string[] = [ref.canonicalUrl];
    const lines: string[] = [
      `[eh_browse gallery] ${cleanText(gal.title || `Gallery ${ref.gid}`, 180)}`,
      ...(gal.titleJpn ? [`日文标题：${cleanText(gal.titleJpn, 180)}`] : []),
      `链接：${ref.canonicalUrl}`,
      `信息：${[
        gal.category ? cleanText(gal.category, 30) : "",
        gal.pages !== null ? `${gal.pages} 页` : "",
        gal.fileSize ? cleanText(gal.fileSize, 30) : "",
        gal.rating ? `评分 ${cleanText(gal.rating, 16)}` : "",
        gal.uploader ? `上传者 ${cleanText(gal.uploader, 40)}` : "",
        gal.posted ? `发布 ${cleanText(gal.posted, 30)}` : "",
      ].filter(Boolean).join(" | ")}`,
    ];

    const tagLines: string[] = [];
    for (const [ns, vals] of Object.entries(gal.tags)) {
      tagLines.push(`  - ${cleanText(ns, 24)}: ${vals.slice(0, 15).map((v) => cleanText(v, 40)).join(", ")}`);
    }
    if (tagLines.length > 0) {
      lines.push(`标签：\n${tagLines.slice(0, 12).join("\n")}`);
    }
    if (gal.pageLinks.length > 0) {
      const sample = gal.pageLinks.slice(0, 5);
      for (const pl of sample) verifiedUrls.push(pl.url);
      lines.push(`前几页阅读链接：${sample.map((p) => `P${p.page}=${p.url}`).join(" ; ")}`);
    }
    if (coverRelPath) {
      lines.push(`封面已保存（可直接传给 say_media 发送）：${coverRelPath}`);
    }

    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  if (args.action === "page") {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    const readerRef = parseEhReaderUrl(rawUrl);
    const galleryRef = readerRef ? null : parseEhGalleryUrl(rawUrl);
    if (!readerRef && !galleryRef) {
      throw new Error(messages["eh_browse_url_bad"] ?? "请提供合法的画廊或阅读页链接");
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
      const { html: gHtml, status: gStatus } = await fetchHtml(ehFetch, galleryRef!.canonicalUrl, signal, messages);
      let gal = parseEhGalleryHtml(gHtml, galleryRef!.canonicalUrl);
      if (gal.blocked) {
        throw new Error(`打开画廊受阻（HTTP ${gStatus}）：${gal.blocked}`);
      }
      assertHtmlStatusOk(gStatus, "打开画廊");
      galleryTitle = gal.title;

      let matched = gal.pageLinks.find((p) => p.page === requestedPage);
      if (!matched && gal.pageLinks.length > 0 && requestedPage > gal.pageLinks[gal.pageLinks.length - 1]!.page) {
        const perSlice = Math.max(1, gal.pageLinks.length);
        const sliceIdx = Math.floor((requestedPage - 1) / perSlice);
        const sliceUrl = `${galleryRef!.canonicalUrl}?p=${sliceIdx}`;
        const { html: sliceHtml, status: sliceStatus } = await fetchHtml(ehFetch, sliceUrl, signal, messages);
        gal = parseEhGalleryHtml(sliceHtml, galleryRef!.canonicalUrl);
        if (gal.blocked) {
          throw new Error(`打开画廊分页受阻（HTTP ${sliceStatus}）：${gal.blocked}`);
        }
        assertHtmlStatusOk(sliceStatus, "打开画廊分页");
        matched = gal.pageLinks.find((p) => p.page === requestedPage);
      }
      if (!matched) {
        throw new Error(messages["eh_browse_page_missing"] ?? `未能定位到第 ${requestedPage} 页阅读链接`);
      }
      targetReaderUrl = matched.url;
      verifiedUrls.push(matched.url);
    }

    const { html: rHtml, status: rStatus } = await fetchHtml(ehFetch, targetReaderUrl, signal, messages);
    const reader = parseEhReaderHtml(rHtml);
    if (reader.blocked) {
      throw new Error(`打开阅读页受阻（HTTP ${rStatus}）：${reader.blocked}`);
    }
    assertHtmlStatusOk(rStatus, "打开阅读页");
    if (reader.is509) {
      throw new Error(messages["eh_browse_509"] ?? "站点返回 509 限流图");
    }
    if (!reader.imageUrl) {
      throw new Error(messages["eh_browse_image_bad"] ?? "未在阅读页找到图片地址");
    }

    const img = await fetchImage(ehFetch, reader.imageUrl, signal, messages);
    const relPath = writeEhImage(mediaRoot, reader.imageUrl, img.bytes, messages);

    if (reader.nextUrl) {
      verifiedUrls.push(reader.nextUrl);
    }
    if (round !== undefined) recordSeenLinks(round, verifiedUrls.flatMap(ehEquivalentUrls));
    const lines: string[] = [
      `[eh_browse page]${galleryTitle ? ` ${cleanText(galleryTitle, 140)}` : ""}`,
      `阅读页：${targetReaderUrl}`,
      ...(reader.page !== undefined && reader.totalPages !== undefined
        ? [`页码：${reader.page} / ${reader.totalPages}`]
        : []),
      ...(reader.nextUrl ? [`下一页：${reader.nextUrl}`] : []),
      `图片已保存（${img.bytes.byteLength} 字节，可直接传给 say_media 发送）：${relPath}`,
    ];
    return { output: [{ type: "text", text: lines.join("\n") }] };
  }

  throw new Error("不支持的 action");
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
