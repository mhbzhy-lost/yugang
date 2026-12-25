import type { HotlistClientPort, HotlistItem } from "../domain/ports_ext.ts";

export const DEFAULT_SIXTY_BASE_URL = "http://sixty:4399";
export const DEFAULT_DAILYHOT_BASE_URL = "http://dailyhot:6688";
export const DEFAULT_HOTLIST_TIMEOUT_MS = 10_000;
const MAX_LIMIT = 50;

export type HotlistBackend = "sixty" | "dailyhot";

export interface HotlistSourceRoute {
  readonly backend: HotlistBackend;
  readonly path: string;
}

export interface HttpHotlistClientOptions {
  readonly sixtyBaseUrl?: string;
  readonly dailyhotBaseUrl?: string;
  readonly routes?: Readonly<Record<string, HotlistSourceRoute>>;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_ROUTES: Readonly<Record<string, HotlistSourceRoute>> = {
  weibo_hot: { backend: "dailyhot", path: "/weibo" },
  baidu_hot: { backend: "dailyhot", path: "/baidu" },
  zhihu_hot: { backend: "dailyhot", path: "/zhihu" },
  zhihu_daily: { backend: "dailyhot", path: "/zhihu-daily" },
  bili_hot: { backend: "dailyhot", path: "/bilibili" },
  bilibili_hot: { backend: "dailyhot", path: "/bilibili" },
  github: { backend: "dailyhot", path: "/github" },
  "36kr": { backend: "dailyhot", path: "/36kr" },
  ithome: { backend: "dailyhot", path: "/ithome" },
  sspai: { backend: "dailyhot", path: "/sspai" },
  geekpark: { backend: "dailyhot", path: "/geekpark" },
  dgtle: { backend: "dailyhot", path: "/dgtle" },
  ifanr: { backend: "dailyhot", path: "/ifanr" },
  thepaper: { backend: "dailyhot", path: "/thepaper" },
  qq_news: { backend: "dailyhot", path: "/qq-news" },
  sina_news: { backend: "dailyhot", path: "/sina-news" },
  toutiao: { backend: "dailyhot", path: "/toutiao" },
  acfun: { backend: "dailyhot", path: "/acfun" },
  ngabbs: { backend: "dailyhot", path: "/ngabbs" },
  yystv: { backend: "dailyhot", path: "/yystv" },
  miyoushe: { backend: "dailyhot", path: "/miyoushe" },
  genshin: { backend: "dailyhot", path: "/genshin" },
  starrail: { backend: "dailyhot", path: "/starrail" },
  honkai: { backend: "dailyhot", path: "/honkai" },
  "60s": { backend: "sixty", path: "/v2/60s" },
  sixty_news: { backend: "sixty", path: "/v2/60s" },
  sixty_weibo: { backend: "sixty", path: "/v2/weibo" },
  sixty_zhihu: { backend: "sixty", path: "/v2/zhihu" },
  sixty_bili: { backend: "sixty", path: "/v2/bili" },
};

function sanitizeMessage(raw: string): string {
  return (
    raw
      .split(/\r?\n/)[0]
      ?.replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{6,}/gi, "[REDACTED]")
      .slice(0, 200) ?? "hotlist_error"
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return "";
}

function readTimestampMs(rec: Record<string, unknown>): number | undefined {
  for (const key of ["publishedAtMs", "timestamp", "time", "published_at"]) {
    const val = rec[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val < 10_000_000_000 ? Math.floor(val * 1000) : Math.floor(val);
    }
    if (typeof val === "string" && val.trim().length > 0) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url);
}

function extractRawItems(payload: unknown, fallbackLink: string): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];
  if (Array.isArray(root.data)) return root.data;
  const dataRec = asRecord(root.data);
  if (dataRec) {
    if (Array.isArray(dataRec.list)) return dataRec.list;
    if (Array.isArray(dataRec.items)) return dataRec.items;
    if (Array.isArray(dataRec.news)) {
      const baseLink = readString(dataRec, ["link", "url"]) || fallbackLink;
      const anchorBase = baseLink.split("#")[0] || fallbackLink;
      return dataRec.news.map((entry, idx) =>
        typeof entry === "string" ? { title: entry, url: `${anchorBase}#item-${idx + 1}` } : entry,
      );
    }
  }
  if (Array.isArray(root.items)) return root.items;
  return [];
}

function normalizeItems(
  source: string,
  payload: unknown,
  limit: number,
  fallbackLink: string,
): HotlistItem[] {
  const cap = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 10)));
  const rawItems = extractRawItems(payload, fallbackLink);
  const out: HotlistItem[] = [];
  for (let i = 0; i < rawItems.length && out.length < cap; i++) {
    const rec = asRecord(rawItems[i]);
    if (!rec) continue;
    const title = readString(rec, ["title", "word", "name", "text"]);
    const url = readString(rec, ["url", "mobileUrl", "link", "href"]);
    if (!title || !isHttpUrl(url)) continue;
    const summary = readString(rec, ["summary", "desc", "description", "excerpt"]);
    const publishedAtMs = readTimestampMs(rec);
    const refRaw = readString(rec, ["ref", "id"]);
    const item: HotlistItem = {
      ref: refRaw || `${source}:${out.length + 1}`,
      source,
      title,
      url,
      ...(summary ? { summary } : {}),
      ...(publishedAtMs !== undefined ? { publishedAtMs } : {}),
    };
    out.push(item);
  }
  return out;
}

export class HttpHotlistClient implements HotlistClientPort {
  private readonly sixtyBaseUrl: string;
  private readonly dailyhotBaseUrl: string;
  private readonly routes: Readonly<Record<string, HotlistSourceRoute>>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpHotlistClientOptions = {}) {
    this.sixtyBaseUrl = (opts.sixtyBaseUrl ?? DEFAULT_SIXTY_BASE_URL).replace(/\/+$/, "");
    this.dailyhotBaseUrl = (opts.dailyhotBaseUrl ?? DEFAULT_DAILYHOT_BASE_URL).replace(/\/+$/, "");
    this.routes = { ...DEFAULT_ROUTES, ...(opts.routes ?? {}) };
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HOTLIST_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private resolveUrl(source: string): string {
    const cleanSource = source.trim();
    const route = Object.hasOwn(this.routes, cleanSource) ? this.routes[cleanSource] : undefined;
    if (route) {
      const base = route.backend === "sixty" ? this.sixtyBaseUrl : this.dailyhotBaseUrl;
      const path = route.path.startsWith("/") ? route.path : `/${route.path}`;
      return `${base}${path}`;
    }
    if (cleanSource.startsWith("sixty:")) {
      const path = cleanSource.slice("sixty:".length).replace(/^\/+/, "");
      return `${this.sixtyBaseUrl}/${path}`;
    }
    if (cleanSource.startsWith("dailyhot:")) {
      const path = cleanSource.slice("dailyhot:".length).replace(/^\/+/, "");
      return `${this.dailyhotBaseUrl}/${path}`;
    }
    throw new Error(`未知热榜源：${sanitizeMessage(cleanSource)}`);
  }

  async fetchSource(
    source: string,
    limit: number,
    externalSignal?: AbortSignal,
  ): Promise<readonly HotlistItem[]> {
    const url = this.resolveUrl(source);
    if (externalSignal?.aborted) throw new Error("热榜请求已中止");
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`热榜服务 HTTP ${res.status} (${source})`);
      }
      const payload: unknown = await res.json();
      return normalizeItems(source.trim(), payload, limit, url);
    } catch (err) {
      if (timedOut) throw new Error(`热榜请求超时 (${source})`);
      if (externalSignal?.aborted) throw new Error(`热榜请求已中止 (${source})`);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`热榜拉取失败：${sanitizeMessage(msg)}`);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }
}
