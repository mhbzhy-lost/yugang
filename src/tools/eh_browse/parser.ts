import { readFileSync } from "node:fs";
import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";
/**
 * E-Hentai / ExHentai 确定性 HTML 解析与图片魔数校验（零外部 DOM 依赖，纯函数）。
 *
 * 覆盖：
 * - 搜索/首页列表（Compact / Extended / Minimal / Thumbnail 常见布局）
 * - 画廊详情页（标题、日文标题、分类、上传者、页数、评分、分命名空间标签、封面图、阅读页链接）
 * - 单页阅读页（主图 `<img id="img" src="...">`、页码、下一页、509 限流识别）
 * - 图片字节魔数检测（JPEG / PNG / WebP / GIF）
 */

export type EhSite = "exhentai" | "e-hentai";

export type EhCategory =
  | "Doujinshi"
  | "Manga"
  | "Artist CG"
  | "Game CG"
  | "Western"
  | "Non-H"
  | "Image Set"
  | "Cosplay"
  | "Asian Porn"
  | "Misc";

export type EhToplistPeriod = "day" | "month" | "year" | "all";

export const EH_CATEGORY_BITS: Readonly<Record<EhCategory, number>> = {
  Misc: 1,
  Doujinshi: 2,
  Manga: 4,
  "Artist CG": 8,
  "Game CG": 16,
  "Image Set": 32,
  Cosplay: 64,
  "Asian Porn": 128,
  "Non-H": 256,
  Western: 512,
};

export const EH_TOPLIST_CODES: Readonly<Record<EhToplistPeriod, string>> = {
  day: "15",
  month: "13",
  year: "12",
  all: "11",
};

export interface EhSearchUrlOptions {
  readonly minRating?: number;
  readonly excludeCategories?: readonly EhCategory[];
  readonly next?: string;
}

export interface EhGalleryRef {
  readonly site: EhSite;
  readonly gid: string;
  readonly token: string;
  readonly canonicalUrl: string;
}

export interface EhReaderRef {
  readonly site: EhSite;
  readonly ptoken: string;
  readonly gid: string;
  readonly page: number;
  readonly canonicalUrl: string;
}

export interface EhSearchItem {
  readonly gid: string;
  readonly token: string;
  readonly url: string;
  readonly title: string;
  readonly category: string;
  readonly uploader: string;
  readonly posted: string;
  readonly pages: number | null;
  readonly tags: string[];
  readonly rating?: number;
  readonly thumbUrl?: string;
}

export interface EhSearchResult {
  readonly blocked?: string;
  readonly totalResultsText?: string;
  readonly nextCursor?: string;
  readonly items: EhSearchItem[];
}

export interface EhPageLink {
  readonly page: number;
  readonly url: string;
}

export interface EhGalleryResult {
  readonly blocked?: string;
  readonly url: string;
  readonly title: string;
  readonly titleJpn?: string;
  readonly category: string;
  readonly uploader?: string;
  readonly posted?: string;
  readonly fileSize?: string;
  readonly pages: number | null;
  readonly rating?: string;
  readonly coverUrl?: string;
  readonly tags: Record<string, string[]>;
  readonly pageLinks: EhPageLink[];
}

export interface EhReaderResult {
  readonly blocked?: string;
  readonly is509: boolean;
  readonly imageUrl?: string;
  readonly page?: number;
  readonly totalPages?: number;
  readonly nextUrl?: string;
}

const EH_HOSTS: Readonly<Record<string, EhSite>> = {
  "exhentai.org": "exhentai",
  "e-hentai.org": "e-hentai",
};

const SITE_ORIGINS: Readonly<Record<EhSite, string>> = {
  exhentai: "https://exhentai.org",
  "e-hentai": "https://e-hentai.org",
};

/** 已知 Sad Panda 占位 GIF 的常见字节特征（极小 GIF 或 /img/509.gif URL）。 */
const FIFTY_NINE_PATH_RE = /\/img\/509\.gif(?:$|\?)/i;

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function buildEhSearchUrl(site: EhSite, query?: string, options?: EhSearchUrlOptions): string {
  const origin = SITE_ORIGINS[site];
  const params = new URLSearchParams();
  const trimmed = (query ?? "").trim();
  if (trimmed) params.set("f_search", trimmed);
  if (options?.minRating !== undefined && Number.isInteger(options.minRating) && options.minRating >= 2 && options.minRating <= 5) {
    params.set("f_sr", "on");
    params.set("f_srdd", String(options.minRating));
  }
  if (options?.excludeCategories && options.excludeCategories.length > 0) {
    let mask = 0;
    for (const cat of options.excludeCategories) {
      const bit = EH_CATEGORY_BITS[cat];
      if (bit) mask |= bit;
    }
    if (mask > 0) params.set("f_cats", String(mask));
  }
  if (options?.next && /^\d{1,12}$/.test(options.next)) {
    params.set("next", options.next);
  }
  const qs = params.toString();
  return qs ? `${origin}/?${qs}` : `${origin}/`;
}

export function buildEhPopularUrl(site: EhSite): string {
  return `${SITE_ORIGINS[site]}/popular`;
}

export function buildEhToplistUrl(period: EhToplistPeriod = "day"): string {
  const tl = EH_TOPLIST_CODES[period] ?? EH_TOPLIST_CODES.day;
  return `${SITE_ORIGINS["e-hentai"]}/toplist.php?tl=${tl}`;
}

/** 从列表项 `<div class="ir" style="background-position:...">` 解析 0.0–5.0 星级评分。 */
export function parseEhRatingFromStyle(style: string): number | undefined {
  const m = /background-position:\s*(-?\d+)(?:px)?\s+(-?\d+)(?:px)?/i.exec(style);
  if (!m) return undefined;
  const x = Number.parseInt(m[1]!, 10);
  const y = Number.parseInt(m[2]!, 10);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const raw = 5 + x / 16 - (y <= -16 ? 0.5 : 0);
  const clamped = Math.max(0, Math.min(5, Math.round(raw * 2) / 2));
  return clamped;
}

export function parseEhGalleryUrl(rawUrl: string): EhGalleryRef | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const site = EH_HOSTS[parsed.hostname.toLowerCase()];
  if (!site) return null;
  const match = /^\/g\/(\d+)\/([0-9a-fA-F]{6,32})\/?$/.exec(parsed.pathname);
  if (!match) return null;
  const gid = match[1]!;
  const token = match[2]!.toLowerCase();
  return {
    site,
    gid,
    token,
    canonicalUrl: `${SITE_ORIGINS[site]}/g/${gid}/${token}/`,
  };
}

export function parseEhReaderUrl(rawUrl: string): EhReaderRef | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const site = EH_HOSTS[parsed.hostname.toLowerCase()];
  if (!site) return null;
  const match = /^\/s\/([0-9a-fA-F]{6,32})\/(\d+)-(\d+)\/?$/.exec(parsed.pathname);
  if (!match) return null;
  const ptoken = match[1]!.toLowerCase();
  const gid = match[2]!;
  const page = Number.parseInt(match[3]!, 10);
  if (!Number.isInteger(page) || page < 1) return null;
  return {
    site,
    ptoken,
    gid,
    page,
    canonicalUrl: `${SITE_ORIGINS[site]}/s/${ptoken}/${gid}-${page}`,
  };
}

/** 未注入 messages 时（直接调用解析器的测试）回落到本工具包自带的 messages.json；线上一律由 tool.ts 注入。 */
let ownMessages: Record<string, string> | undefined;
function msgsOf(messages?: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  if (messages) return messages;
  ownMessages ??= JSON.parse(readFileSync(new URL("./messages.json", import.meta.url), "utf8")) as Record<string, string>;
  return ownMessages;
}

function detectBlockedPage(html: string, messages?: Readonly<Record<string, string>>): string | undefined {
  messages = msgsOf(messages);
  const trimmed = html.trim();
  if (!trimmed) return requireMessage(messages, "eh_browse_blocked_empty");
  if (/(?:Your|This) IP address has been temporarily banned/i.test(trimmed)) {
    const expiry = /The ban expires in ([^.<]+)/i.exec(trimmed)?.[1]?.trim();
    return expiry ? renderPromptMessage(messages, "eh_browse_blocked_ip_banned_expiry", { expiry }) : requireMessage(messages, "eh_browse_blocked_ip_banned");
  }
  if (/You are opening pages too fast/i.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_too_fast");
  }
  if (/Non-existing toplist/i.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_toplist");
  }
  if (/You have exceeded your image viewing limits/i.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_quota");
  }
  if (/This gallery has been removed or is unavailable/i.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_removed");
  }
  if (/Key missing, or incorrect key provided/i.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_token");
  }
  if (/^GIF8[79]a/.test(trimmed)) {
    return requireMessage(messages, "eh_browse_blocked_sad_panda");
  }
  return undefined;
}

export function parseEhSearchHtml(html: string, limit = 10, messages?: Readonly<Record<string, string>>): EhSearchResult {
  const blocked = detectBlockedPage(html, messages);
  if (blocked) return { blocked, items: [] };

  const maxItems = Math.max(1, Math.min(20, Math.floor(limit)));
  const totalMatch = /Found\s+[\d,]+\s+results?\.?/i.exec(html);
  const totalResultsText = totalMatch ? totalMatch[0] : undefined;

  const items: EhSearchItem[] = [];
  const seenGids = new Set<string>();

  // 逐行 <tr>（Compact/Extended/Minimal）优先解析
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(html)) !== null && items.length < maxItems) {
    const rowHtml = rowMatch[1] ?? "";
    const linkMatch = /href="(https?:\/\/(?:exhentai|e-hentai)\.org\/g\/(\d+)\/([0-9a-fA-F]+)\/?)"/i.exec(rowHtml);
    if (!linkMatch) continue;
    const rawHref = linkMatch[1]!;
    const ref = parseEhGalleryUrl(rawHref);
    if (!ref || seenGids.has(ref.gid)) continue;
    seenGids.add(ref.gid);

    const titleMatch = /<div[^>]*class="[^"]*\bglink\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(rowHtml);
    const title = titleMatch ? stripTags(titleMatch[1]!) : `Gallery ${ref.gid}`;

    const catMatch = /<div[^>]*class="[^"]*\b(?:cn|cs)\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(rowHtml);
    const category = catMatch ? stripTags(catMatch[1]!) : "";

    const postedMatch = /id="posted_\d+"[^>]*>([\s\S]*?)<\/div>/i.exec(rowHtml);
    const posted = postedMatch ? stripTags(postedMatch[1]!) : "";

    const pagesMatch = /(\d+)\s+pages?\b/i.exec(rowHtml);
    const pages = pagesMatch ? Number.parseInt(pagesMatch[1]!, 10) : null;

    const uploaderMatch = /\/uploader\/[^"]+"[^>]*>([\s\S]*?)<\/a>/i.exec(rowHtml);
    const uploader = uploaderMatch ? stripTags(uploaderMatch[1]!) : "";

    const thumbMatch = /(?:data-src|src)="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp))"/i.exec(rowHtml);
    const thumbUrl = thumbMatch ? decodeHtmlEntities(thumbMatch[1]!) : undefined;

    const ratingStyleMatch = /<div[^>]*class="[^"]*\bir\b[^"]*"[^>]*style="([^"]+)"/i.exec(rowHtml);
    const rating = ratingStyleMatch ? parseEhRatingFromStyle(ratingStyleMatch[1]!) : undefined;

    const tags: string[] = [];
    const tagRe = /<div[^>]*class="[^"]*\bgt\b[^"]*"[^>]*title="([^"]+)"/gi;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRe.exec(rowHtml)) !== null && tags.length < 12) {
      const t = decodeHtmlEntities(tagMatch[1]!).trim();
      if (t) tags.push(t);
    }

    items.push({
      gid: ref.gid,
      token: ref.token,
      url: ref.canonicalUrl,
      title,
      category,
      uploader,
      posted,
      pages,
      tags,
      ...(rating !== undefined ? { rating } : {}),
      ...(thumbUrl ? { thumbUrl } : {}),
    });
  }

  // Thumbnail 视图兜底（无 <tr>，按 gl1t 卡片提取）
  if (items.length === 0) {
    const cardRe = /<div[^>]*class="[^"]*\bgl1t\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
    let cardMatch: RegExpExecArray | null;
    while ((cardMatch = cardRe.exec(html)) !== null && items.length < maxItems) {
      const cardHtml = cardMatch[1] ?? "";
      const linkMatch = /href="(https?:\/\/(?:exhentai|e-hentai)\.org\/g\/(\d+)\/([0-9a-fA-F]+)\/?)"/i.exec(cardHtml);
      if (!linkMatch) continue;
      const ref = parseEhGalleryUrl(linkMatch[1]!);
      if (!ref || seenGids.has(ref.gid)) continue;
      seenGids.add(ref.gid);
      const titleMatch = /<span[^>]*class="[^"]*\bglink\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(cardHtml)
        ?? /<div[^>]*class="[^"]*\bglink\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(cardHtml);
      const pagesMatch = /(\d+)\s+pages?\b/i.exec(cardHtml);
      const ratingStyleMatch = /<div[^>]*class="[^"]*\bir\b[^"]*"[^>]*style="([^"]+)"/i.exec(cardHtml);
      const rating = ratingStyleMatch ? parseEhRatingFromStyle(ratingStyleMatch[1]!) : undefined;
      items.push({
        gid: ref.gid,
        token: ref.token,
        url: ref.canonicalUrl,
        title: titleMatch ? stripTags(titleMatch[1]!) : `Gallery ${ref.gid}`,
        category: "",
        uploader: "",
        posted: "",
        pages: pagesMatch ? Number.parseInt(pagesMatch[1]!, 10) : null,
        tags: [],
        ...(rating !== undefined ? { rating } : {}),
      });
    }
  }

  const unextHref = /<a[^>]*\bid="unext"[^>]*\bhref="([^"]+)"/i.exec(html)?.[1];
  const nextCursorMatch = unextHref
    ? /[?&]next=(\d{1,12})\b/.exec(decodeHtmlEntities(unextHref))
    : undefined;
  const nextCursor = nextCursorMatch ? nextCursorMatch[1] : undefined;

  return {
    ...(totalResultsText ? { totalResultsText } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    items,
  };
}

export function parseEhGalleryHtml(html: string, galleryUrl: string, messages?: Readonly<Record<string, string>>): EhGalleryResult {
  const blocked = detectBlockedPage(html, messages);
  if (blocked) {
    return { blocked, url: galleryUrl, title: "", category: "", pages: null, tags: {}, pageLinks: [] };
  }

  const gnMatch = /<h1[^>]*id="gn"[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const gjMatch = /<h1[^>]*id="gj"[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const title = gnMatch ? stripTags(gnMatch[1]!) : "";
  const titleJpn = gjMatch ? stripTags(gjMatch[1]!) || undefined : undefined;

  const catMatch = /<div[^>]*id="gdc"[^>]*>[\s\S]*?<div[^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const category = catMatch ? stripTags(catMatch[1]!) : "";

  const uploaderMatch = /<div[^>]*id="gdn"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(html);
  const uploader = uploaderMatch ? stripTags(uploaderMatch[1]!) || undefined : undefined;

  const extractGdd = (label: string): string | undefined => {
    const re = new RegExp(`<td[^>]*class="gdt1"[^>]*>\\s*${label}\\s*</td>\\s*<td[^>]*class="gdt2"[^>]*>([\\s\\S]*?)</td>`, "i");
    const m = re.exec(html);
    return m ? stripTags(m[1]!) || undefined : undefined;
  };
  const posted = extractGdd("Posted:");
  const fileSize = extractGdd("File Size:");
  const lengthRaw = extractGdd("Length:");
  const pagesMatch = lengthRaw ? /(\d+)/.exec(lengthRaw) : null;
  const pages = pagesMatch ? Number.parseInt(pagesMatch[1]!, 10) : null;

  const ratingMatch = /id="rating_label"[^>]*>[^0-9]*([0-9.]+)/i.exec(html);
  const rating = ratingMatch ? ratingMatch[1] : undefined;

  const coverMatch = /id="gd1"[\s\S]{0,400}?url\((['"]?)(https?:\/\/[^'")\s]+)\1\)/i.exec(html);
  const coverUrl = coverMatch ? decodeHtmlEntities(coverMatch[2]!) : undefined;

  const tags: Record<string, string[]> = {};
  const tagSectionMatch = /<div[^>]*id="taglist"[^>]*>([\s\S]*?)<\/table>/i.exec(html);
  const tagSection = tagSectionMatch ? tagSectionMatch[1]! : html;
  const tagRowRe = /<tr\b[^>]*>\s*<td[^>]*class="tc"[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi;
  let tagRow: RegExpExecArray | null;
  while ((tagRow = tagRowRe.exec(tagSection)) !== null) {
    const ns = stripTags(tagRow[1]!).replace(/:$/, "").trim();
    if (!ns) continue;
    const vals: string[] = [];
    const anchorRe = /<a[^>]*>([\s\S]*?)<\/a>/gi;
    let a: RegExpExecArray | null;
    while ((a = anchorRe.exec(tagRow[2]!)) !== null && vals.length < 30) {
      const v = stripTags(a[1]!);
      if (v) vals.push(v);
    }
    if (vals.length > 0) tags[ns] = vals;
  }

  const expectedGid = parseEhGalleryUrl(galleryUrl)?.gid;
  const beforeComments = html.split(/<div\b[^>]*\bid=["']cdiv["'][^>]*>/i)[0] ?? html;
  const gdtMatch = /<div\b[^>]*\bid=["']gdt["'][^>]*>([\s\S]*)/i.exec(beforeComments);
  const thumbSection = gdtMatch ? gdtMatch[1]! : beforeComments;

  const pageLinks: EhPageLink[] = [];
  const seenPages = new Set<number>();
  const readerLinkRe = /href="(https?:\/\/(?:exhentai|e-hentai)\.org\/s\/[0-9a-fA-F]+\/\d+-\d+)"/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = readerLinkRe.exec(thumbSection)) !== null) {
    const parsed = parseEhReaderUrl(linkMatch[1]!);
    if (!parsed || seenPages.has(parsed.page)) continue;
    if (expectedGid && parsed.gid !== expectedGid) continue;
    seenPages.add(parsed.page);
    pageLinks.push({ page: parsed.page, url: parsed.canonicalUrl });
  }
  pageLinks.sort((a, b) => a.page - b.page);

  return {
    url: galleryUrl,
    title,
    ...(titleJpn ? { titleJpn } : {}),
    category,
    ...(uploader ? { uploader } : {}),
    ...(posted ? { posted } : {}),
    ...(fileSize ? { fileSize } : {}),
    pages,
    ...(rating ? { rating } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    tags,
    pageLinks,
  };
}

export function parseEhReaderHtml(html: string, messages?: Readonly<Record<string, string>>): EhReaderResult {
  const blocked = detectBlockedPage(html, messages);
  if (blocked) return { blocked, is509: false };

  const imgMatch =
    /<img[^>]*\bid="img"[^>]*\bsrc="([^"]+)"/i.exec(html) ??
    /<img[^>]*\bsrc="([^"]+)"[^>]*\bid="img"/i.exec(html);
  const imageUrl = imgMatch ? decodeHtmlEntities(imgMatch[1]!).trim() : undefined;
  const is509 = Boolean(imageUrl && FIFTY_NINE_PATH_RE.test(imageUrl));

  const pageMatch = /<div[^>]*class="sn"[^>]*>[\s\S]*?<span>(\d+)<\/span>\s*\/\s*<span>(\d+)<\/span>/i.exec(html);
  const page = pageMatch ? Number.parseInt(pageMatch[1]!, 10) : undefined;
  const totalPages = pageMatch ? Number.parseInt(pageMatch[2]!, 10) : undefined;

  const nextMatch = /<div[^>]*id="i3"[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/(?:exhentai|e-hentai)\.org\/s\/[0-9a-fA-F]+\/\d+-\d+)"/i.exec(html);
  const nextUrl = nextMatch ? parseEhReaderUrl(nextMatch[1]!)?.canonicalUrl : undefined;

  return {
    is509,
    ...(imageUrl ? { imageUrl } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(totalPages !== undefined ? { totalPages } : {}),
    ...(nextUrl ? { nextUrl } : {}),
  };
}

export function detectImageExtFromBytes(buf: Buffer): "jpg" | "png" | "webp" | "gif" | null {
  if (!buf || buf.byteLength < 6) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  const gifHead = buf.subarray(0, 6).toString("ascii");
  if (gifHead === "GIF87a" || gifHead === "GIF89a") return "gif";
  return null;
}

/** 识别已知 509 限流 / Sad Panda 占位 GIF（按 URL 或极小尺寸特征）以避免把占位图当正文图落盘。 */
export function isEhPlaceholderImage(imageUrl: string, bytes: Buffer): boolean {
  if (FIFTY_NINE_PATH_RE.test(imageUrl)) return true;
  const ext = detectImageExtFromBytes(bytes);
  // ExHentai Sad Panda 占位 GIF 固定 ~9615 字节（与非 /h/ 的站内根路径返回）
  if (ext === "gif" && bytes.byteLength === 9615) return true;
  return false;
}
