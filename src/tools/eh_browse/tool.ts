/**
 * eh_browse 工具包 —— E-Hentai / ExHentai 确定性窄接口。
 *
 * 通过 browser-server 白名单 `POST /eh/fetch` 复用 `_shared` / 人格登录态与双层 SSRF 守卫：
 * - Cookie 永不出侧车；
 * - 全部外部文本经 sanitizeExternalText 清洗后见模型；
 * - 跳过通用 withSeenLinkHarvest，仅对校验通过的 e-hentai / exhentai 网址显式 recordSeenLinks；
 * - 抓取的原图经魔数与占位图校验后落盘 `<MEDIA_ROOT>/eh/<ts>-<rand>.<ext>` 供 say_media 直发。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { BrowserClientError, createHttpBrowserClient, type BrowserClient } from "../../browser/client.ts";
import { recordSeenLinks } from "../../egress/seen-links.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { MEDIA_ROOT } from "../../paths.ts";
import { isBrowserBusy, tryAcquireBrowserLock } from "../browser-shared.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import {
  buildEhSearchUrl,
  detectImageExtFromBytes,
  isEhPlaceholderImage,
  parseEhGalleryHtml,
  parseEhGalleryUrl,
  parseEhReaderHtml,
  parseEhReaderUrl,
  parseEhSearchHtml,
  type EhSite,
} from "./parser.ts";

interface EhBrowseArgs {
  action: "search" | "gallery" | "page";
  site?: EhSite;
  query?: string;
  url?: string;
  page?: number;
  limit?: number;
  downloadCover?: boolean;
}

const DEFAULT_PERSONA = "默认";
const MAX_QUERY_CHARS = 300;

function resolveClient(deps: ToolPackageDeps): BrowserClient | undefined {
  if (deps.browserClient) return deps.browserClient;
  const baseUrl = deps.browserServerUrl?.trim();
  if (!baseUrl) return undefined;
  return createHttpBrowserClient({
    baseUrl,
    token: deps.browserServerToken,
  });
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

function mapClientError(err: unknown, messages: Record<string, string>): Error {
  if (err instanceof BrowserClientError) {
    if (err.kind === "busy") {
      return new Error(messages["eh_browse_busy"] ?? "浏览器侧车正忙");
    }
    if (err.kind === "unavailable") {
      return new Error(messages["eh_browse_unavailable"] ?? "浏览器侧车不可用");
    }
    if (
      err.status === 422 ||
      err.remoteCode === "non_image_response" ||
      err.remoteCode === "empty_image_response" ||
      err.remoteCode === "upstream_http_error"
    ) {
      return new Error(messages["eh_browse_image_bad"] ?? "未能拉取到有效图片文件");
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function fetchHtml(
  client: BrowserClient,
  persona: string,
  url: string,
  signal: AbortSignal | undefined,
  messages: Record<string, string>,
): Promise<{ html: string; finalUrl: string; status: number }> {
  if (typeof client.ehFetch !== "function") {
    throw new Error(messages["eh_browse_unavailable"] ?? "浏览器侧车不支持 /eh/fetch");
  }
  try {
    const res = await client.ehFetch({ persona, url, mode: "html", timeoutMs: 20_000 }, signal);
    if (!res.ok) {
      throw new Error(res.error || `HTTP ${res.status ?? "unknown"}`);
    }
    return {
      html: res.bodyText ?? "",
      finalUrl: res.finalUrl ?? url,
      status: res.status ?? 200,
    };
  } catch (err) {
    throw mapClientError(err, messages);
  }
}

async function fetchImage(
  client: BrowserClient,
  persona: string,
  url: string,
  signal: AbortSignal | undefined,
  messages: Record<string, string>,
): Promise<{ bytes: Buffer; finalUrl: string }> {
  if (typeof client.ehFetch !== "function") {
    throw new Error(messages["eh_browse_unavailable"] ?? "浏览器侧车不支持 /eh/fetch");
  }
  try {
    const res = await client.ehFetch({ persona, url, mode: "image", timeoutMs: 25_000 }, signal);
    const upstreamStatus = res.status ?? 200;
    if (
      !res.ok ||
      upstreamStatus < 200 ||
      upstreamStatus >= 300 ||
      !res.bodyBytes ||
      res.bodyBytes.byteLength === 0
    ) {
      throw new Error(messages["eh_browse_image_bad"] ?? "未能拉取到有效图片文件");
    }
    return {
      bytes: res.bodyBytes,
      finalUrl: res.finalUrl ?? url,
    };
  } catch (err) {
    throw mapClientError(err, messages);
  }
}

export function createEhBrowseTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  const messages = deps.prompts.messages;
  const mediaRoot = deps.mediaRoot ?? MEDIA_ROOT;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<EhBrowseArgs>(manifest),
    execute: async (args, api, context) => {
      if (deps.browserEnabled?.() === false) {
        throw new Error(messages["eh_browse_disabled"] ?? "隔离浏览器总开关已关闭");
      }

      const client = resolveClient(deps);
      if (!client || typeof client.ehFetch !== "function") {
        throw new Error(messages["eh_browse_unavailable"] ?? "隔离浏览器服务当前不可用");
      }

      if (isBrowserBusy()) {
        throw new Error(messages["eh_browse_busy"] ?? "浏览器侧车正忙");
      }

      const convKey = String(api.conversationId);
      const scope = deps.sessionScopeOf?.(convKey);
      const persona = scope?.persona || DEFAULT_PERSONA;
      const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;

      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const round = live?.run?.inputs?.[0];

      const releaseBrowserLock = tryAcquireBrowserLock();
      if (!releaseBrowserLock) {
        throw new Error(messages["eh_browse_busy"] ?? "浏览器侧车正忙");
      }

      try {
      if (args.action === "search") {
        const site: EhSite = args.site === "e-hentai" ? "e-hentai" : "exhentai";
        const query = typeof args.query === "string" ? args.query.trim().slice(0, MAX_QUERY_CHARS) : "";
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(20, Math.floor(args.limit)))
            : 10;
        const targetUrl = buildEhSearchUrl(site, query);
        const { html, finalUrl, status } = await fetchHtml(client, persona, targetUrl, signal, messages);
        const parsed = parseEhSearchHtml(html, limit);
        if (parsed.blocked) {
          throw new Error(`访问 ${site} 受阻（HTTP ${status}）：${parsed.blocked}`);
        }
        assertHtmlStatusOk(status, `访问 ${site}`);

        const verifiedUrls: string[] = [finalUrl];
        const lines: string[] = [
          `[eh_browse search] site=${site} status=${status}${query ? ` query=${cleanText(query, 80)}` : " (首页)"}`,
        ];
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
        if (round !== undefined) recordSeenLinks(round, verifiedUrls);
        return { output: [{ type: "text", text: lines.join("\n") }] };
      }

      if (args.action === "gallery") {
        const ref = typeof args.url === "string" ? parseEhGalleryUrl(args.url) : null;
        if (!ref) {
          throw new Error(messages["eh_browse_url_bad"] ?? "请提供合法的画廊链接");
        }
        const { html, status } = await fetchHtml(client, persona, ref.canonicalUrl, signal, messages);
        const gal = parseEhGalleryHtml(html, ref.canonicalUrl);
        if (gal.blocked) {
          throw new Error(`打开画廊受阻（HTTP ${status}）：${gal.blocked}`);
        }
        assertHtmlStatusOk(status, "打开画廊");

        let coverRelPath: string | undefined;
        if (args.downloadCover === true && gal.coverUrl) {
          const img = await fetchImage(client, persona, gal.coverUrl, signal, messages);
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

        if (round !== undefined) recordSeenLinks(round, verifiedUrls);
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
          const { html: gHtml, status: gStatus } = await fetchHtml(
            client,
            persona,
            galleryRef!.canonicalUrl,
            signal,
            messages,
          );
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
            const { html: sliceHtml, status: sliceStatus } = await fetchHtml(
              client,
              persona,
              sliceUrl,
              signal,
              messages,
            );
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

        const { html: rHtml, status: rStatus } = await fetchHtml(client, persona, targetReaderUrl, signal, messages);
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

        const img = await fetchImage(client, persona, reader.imageUrl, signal, messages);
        const relPath = writeEhImage(mediaRoot, reader.imageUrl, img.bytes, messages);

        if (reader.nextUrl) {
          verifiedUrls.push(reader.nextUrl);
        }
        if (round !== undefined) recordSeenLinks(round, verifiedUrls);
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
      } finally {
        releaseBrowserLock();
      }
    },
  });
}
