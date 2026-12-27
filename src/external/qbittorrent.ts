/**
 * qBittorrent WebUI REST API v2 客户端与双后端复合下载器（磁力优先 qBittorrent，HTTP 直链走 aria2）。
 *
 * - `QBITTORRENT_URL` 与 `QBITTORRENT_PASSWORD` 均非空才视为已配置（`QBITTORRENT_USERNAME` 缺省 `admin`）；
 * - 登录一次缓存 `SID` Cookie，遇到 HTTP 403 自动重登一次；所有错误文本经 `cleanUpstreamText` 脱敏密码；
 * - `createQBittorrentClient` 实现与 `Aria2Client` 相同的接口契约（`gid` 为 40 位小写 hex `infoHash`）；
 * - `createCompositeDownloadClient` 统一承接 `/download` 与全能 Worker：
 *     • 磁力优先交 qBittorrent（`libtorrent` 引擎），未配置时回落 aria2；
 *     • HTTP(S) 直链交 aria2；
 *     • `listTasks` 并行聚合两端队列（单端临时离线不阻断另一端）；
 *     • `tellStatus` / `removeTask` 按 ID 长度与格式自动路由（40 位 hash → qB，16 位 GID → aria2）。
 */
import { posix } from "node:path";
import { isBlockedSystemRoot } from "../fish-config-download.ts";
import { readBodyCapped, ResponseTooLargeError } from "../lib/http.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import {
  Aria2Error,
  createAria2Client,
  resolveAria2Config,
  type Aria2AddHttpResult,
  type Aria2AddResult,
  type Aria2Client,
  type Aria2Config,
  type Aria2ListResult,
  type Aria2RemoveResult,
  type Aria2TaskStatus,
} from "./aria2.ts";
import { normalizeMagnetUri } from "./magnet.ts";
import { renderPromptMessage } from "../prompt/index.ts";

export interface QBittorrentConfig {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly downloadDir?: string;
}

export interface QBittorrentClientOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const HASH40_RE = /^[0-9a-f]{40}$/i;
const HASH_PREFIX_RE = /^[0-9a-f]{8,40}$/i;
const ARIA2_GID_RE = /^[0-9a-f]{16}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

function sanitizeDownloadDir(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.includes("\\") || CONTROL_CHAR_RE.test(trimmed)) {
    return undefined;
  }
  if (trimmed.split("/").some((seg) => seg === "." || seg === "..")) return undefined;
  const normalized = posix.normalize(trimmed).replace(/\/+$/, "") || "/";
  if (normalized === "/" || isBlockedSystemRoot(normalized)) return undefined;
  return normalized;
}

/** 从环境变量解析 qBittorrent 配置；缺 URL 或缺密码一律返回 undefined（fail-closed）。 */
export function resolveQBittorrentConfig(env: NodeJS.ProcessEnv = process.env): QBittorrentConfig | undefined {
  const rawUrl = env.QBITTORRENT_URL?.trim();
  const password = env.QBITTORRENT_PASSWORD?.trim();
  if (!rawUrl || !password) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const username = env.QBITTORRENT_USERNAME?.trim() || "admin";
  const downloadDir = sanitizeDownloadDir(env.QBITTORRENT_DOWNLOAD_DIR ?? env.ARIA2_DOWNLOAD_DIR);
  return {
    baseUrl: parsed.href.replace(/\/+$/, ""),
    username,
    password,
    ...(downloadDir ? { downloadDir } : {}),
  };
}

interface RawQbTorrent {
  readonly hash?: string;
  readonly infohash_v1?: string;
  readonly name?: string;
  readonly state?: string;
  readonly size?: number;
  readonly total_size?: number;
  readonly completed?: number;
  readonly dlspeed?: number;
  readonly upspeed?: number;
  readonly num_seeds?: number;
  readonly num_leechs?: number;
  readonly num_complete?: number;
  readonly num_incomplete?: number;
  readonly progress?: number;
  readonly save_path?: string;
}

function mapQbState(rawState: string | undefined, progress: number): Aria2TaskStatus["status"] {
  const s = (rawState ?? "").trim();
  if (s === "error" || s === "missingFiles") return "error";
  if (s === "queuedDL" || s === "allocating" || s === "checkingResumeData") return "waiting";
  if (s === "pausedDL" || s === "stoppedDL") return "paused";
  if (
    s === "uploading" ||
    s === "stalledUP" ||
    s === "forcedUP" ||
    s === "queuedUP" ||
    s === "pausedUP" ||
    s === "stoppedUP" ||
    s === "checkingUP" ||
    progress >= 0.9999
  ) {
    return "complete";
  }
  if (s === "downloading" || s === "metaDL" || s === "forcedMetaDL" || s === "forcedDL" || s === "stalledDL" || s === "checkingDL") {
    return "active";
  }
  return s || "active";
}

function toTaskStatus(raw: RawQbTorrent): Aria2TaskStatus {
  const hash = String(raw.infohash_v1 || raw.hash || "").toLowerCase();
  const totalLength = Number.isFinite(raw.total_size) && (raw.total_size ?? 0) > 0
    ? Number(raw.total_size)
    : Number.isFinite(raw.size) && (raw.size ?? 0) > 0
      ? Number(raw.size)
      : 0;
  const completedLength = Number.isFinite(raw.completed) && (raw.completed ?? 0) > 0 ? Number(raw.completed) : 0;
  const progress = Number.isFinite(raw.progress) ? Math.max(0, Math.min(1, Number(raw.progress))) : 0;
  const progressPercent = Number((progress * 100).toFixed(1));
  const numSeeds = Number.isFinite(raw.num_seeds) ? Math.max(0, Math.trunc(Number(raw.num_seeds))) : 0;
  const numLeechs = Number.isFinite(raw.num_leechs) ? Math.max(0, Math.trunc(Number(raw.num_leechs))) : 0;
  const status = mapQbState(raw.state, progress);
  const rawName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : hash.slice(0, 12);
  const name = raw.state === "metaDL" || raw.state === "forcedMetaDL" ? renderPromptMessage(undefined, "download_task_metadata_pending", { name: rawName }) : rawName;
  const savePath = typeof raw.save_path === "string" && raw.save_path.trim() ? raw.save_path.trim() : undefined;

  return {
    gid: hash,
    status,
    name,
    infoHash: hash,
    totalLength,
    completedLength,
    downloadSpeed: Number.isFinite(raw.dlspeed) && (raw.dlspeed ?? 0) > 0 ? Math.trunc(Number(raw.dlspeed)) : 0,
    uploadSpeed: Number.isFinite(raw.upspeed) && (raw.upspeed ?? 0) > 0 ? Math.trunc(Number(raw.upspeed)) : 0,
    connections: numSeeds + numLeechs,
    numSeeders: numSeeds,
    progressPercent,
    ...(savePath ? { dir: savePath } : {}),
  };
}

function extractSidCookie(res: Response): string | undefined {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === "function"
    ? getSetCookie.call(res.headers)
    : (() => {
        const single = res.headers.get("set-cookie");
        return single ? [single] : [];
      })();
  for (const c of cookies) {
    const m = /(?:^|;\s*)((?:QBT_)?SID(?:_\d+)?=[^;\s]+)/i.exec(c);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

export function createQBittorrentClient(
  config: QBittorrentConfig,
  options: QBittorrentClientOptions = {},
): Aria2Client {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const secrets = [config.password];
  const redact = (msg: string): string => cleanUpstreamText(msg, secrets, 300) || "qBittorrent 请求失败";

  let sidCookie: string | undefined;
  let loginPromise: Promise<void> | undefined;
  const addLocks = new Map<string, Promise<unknown>>();

  async function runWithTimeout<T>(signal: AbortSignal | undefined, fn: (s: AbortSignal) => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Aria2Error("aborted", "下载请求已取消");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort("timeout"), timeoutMs);
    const onAbort = (): void => ctrl.abort("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await fn(ctrl.signal);
    } catch (err) {
      if (err instanceof Aria2Error) throw err;
      if (signal?.aborted) throw new Aria2Error("aborted", "下载请求已取消");
      if (ctrl.signal.aborted) throw new Aria2Error("timeout", "连接 qBittorrent 超时");
      throw new Aria2Error("network_error", redact(`连接 qBittorrent 失败：${err instanceof Error ? err.message : String(err)}`));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function login(signal?: AbortSignal): Promise<void> {
    if (loginPromise) return loginPromise;
    loginPromise = (async () => {
      await runWithTimeout(signal, async (s) => {
        const body = new URLSearchParams({ username: config.username, password: config.password });
        const res = await doFetch(`${config.baseUrl}/api/v2/auth/login`, {
          method: "POST",
          signal: s,
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
        const text = res.status === 204 ? "" : await readBodyCapped(res, 4096, { signal: s }).catch(() => "");
        const trimmed = text.trim();
        const okBody = res.status === 204 || trimmed === "Ok." || trimmed === "";
        if (!res.ok || !okBody) {
          throw new Aria2Error("auth_failed", redact(`qBittorrent 登录失败（HTTP ${res.status}）`));
        }
        const cookie = extractSidCookie(res);
        if (!cookie) {
          throw new Aria2Error("auth_failed", "qBittorrent 登录未返回会话 Cookie");
        }
        sidCookie = cookie;
      });
    })();
    try {
      await loginPromise;
    } finally {
      loginPromise = undefined;
    }
  }

  async function apiRequest(
    path: string,
    init: { method?: "GET" | "POST"; body?: URLSearchParams; signal?: AbortSignal } = {},
  ): Promise<string> {
    if (!sidCookie) await login(init.signal);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await runWithTimeout(init.signal, async (s) => {
        const headers: Record<string, string> = {};
        if (sidCookie) headers["cookie"] = sidCookie;
        if (init.body) headers["content-type"] = "application/x-www-form-urlencoded";
        const r = await doFetch(`${config.baseUrl}${path}`, {
          method: init.method ?? "GET",
          signal: s,
          headers,
          ...(init.body ? { body: init.body.toString() } : {}),
        });
        if (r.status === 403 && attempt === 0) {
          await Promise.resolve(r.body?.cancel?.()).catch(() => undefined);
          return null;
        }
        let text: string;
        try {
          text = await readBodyCapped(r, RESPONSE_MAX_BYTES, { signal: s, label: "qBittorrent" });
        } catch (err) {
          if (err instanceof ResponseTooLargeError) {
            throw new Aria2Error("rpc_error", "qBittorrent 响应体积超限");
          }
          throw err;
        }
        if (!r.ok) {
          throw new Aria2Error("rpc_error", redact(`qBittorrent 接口错误（HTTP ${r.status}）：${text.slice(0, 120)}`));
        }
        return text;
      });
      if (res !== null) return res;
      sidCookie = undefined;
      await login(init.signal);
    }
    throw new Aria2Error("auth_failed", "qBittorrent 鉴权失败");
  }

  async function fetchTorrents(query: string, signal?: AbortSignal): Promise<RawQbTorrent[]> {
    const raw = await apiRequest(`/api/v2/torrents/info${query}`, { method: "GET", signal });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Aria2Error("rpc_error", "qBittorrent 返回内容不是合法 JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new Aria2Error("rpc_error", "qBittorrent 返回任务列表格式异常");
    }
    return parsed as RawQbTorrent[];
  }

  async function resolveHash(rawId: string, signal?: AbortSignal): Promise<RawQbTorrent> {
    const id = rawId.trim().toLowerCase();
    if (!HASH_PREFIX_RE.test(id)) {
      throw new Aria2Error("invalid_gid", `无效的任务 ID：${rawId}`);
    }
    if (HASH40_RE.test(id)) {
      const hits = await fetchTorrents(`?hashes=${encodeURIComponent(id)}`, signal);
      if (hits.length > 0) return hits[0]!;
      throw new Aria2Error("rpc_error", `未找到任务：${id}`);
    }
    const all = await fetchTorrents("", signal);
    const matched = all.filter((t) => String(t.infohash_v1 || t.hash || "").toLowerCase().startsWith(id));
    if (matched.length === 1) return matched[0]!;
    if (matched.length > 1) throw new Aria2Error("invalid_gid", `前缀 ${id} 匹配到多条任务，请提供完整 ID`);
    throw new Aria2Error("rpc_error", `未找到任务：${id}`);
  }

  async function withInfoHashLock<T>(hash: string, fn: () => Promise<T>): Promise<T> {
    const prev = addLocks.get(hash) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => gate);
    addLocks.set(hash, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (addLocks.get(hash) === tail) addLocks.delete(hash);
    }
  }

  function resolveSavePath(rawDir: string | undefined): string | undefined {
    const requested = sanitizeDownloadDir(rawDir);
    if (!requested) return config.downloadDir;
    if (config.downloadDir && config.downloadDir !== "/downloads") {
      if (requested === "/downloads") return config.downloadDir;
      if (requested.startsWith("/downloads/")) {
        return `${config.downloadDir}${requested.slice("/downloads".length)}`;
      }
    }
    return requested;
  }

  return {
    async addMagnet(uri, opts): Promise<Aria2AddResult> {
      const normalized = normalizeMagnetUri(uri);
      if (!normalized) {
        throw new Aria2Error("invalid_magnet", "仅支持合法的 BitTorrent v1 磁力链接（magnet:?xt=urn:btih:...）");
      }
      const dir = resolveSavePath(opts?.dir);
      return withInfoHashLock(normalized.infoHash, async () => {
        const existing = await fetchTorrents(`?hashes=${encodeURIComponent(normalized.infoHash)}`, opts?.signal);
        if (existing.length > 0) {
          const item = toTaskStatus(existing[0]!);
          return {
            gid: item.gid,
            infoHash: normalized.infoHash,
            ...(normalized.displayName ? { displayName: normalized.displayName } : { displayName: item.name }),
            duplicate: true,
            status: item.status,
            ...(item.dir ? { dir: item.dir } : {}),
          };
        }
        const body = new URLSearchParams({ urls: normalized.uri });
        if (dir) body.set("savepath", dir);
        const text = await apiRequest("/api/v2/torrents/add", {
          method: "POST",
          body,
          signal: opts?.signal,
        });
        if (text.trim().toLowerCase() === "fails.") {
          throw new Aria2Error("rpc_error", "qBittorrent 拒绝了该磁力链接");
        }
        return {
          gid: normalized.infoHash,
          infoHash: normalized.infoHash,
          ...(normalized.displayName ? { displayName: normalized.displayName } : {}),
          duplicate: false,
          status: "active",
          ...(dir ? { dir } : {}),
        };
      });
    },

    async addHttpUrl(): Promise<Aria2AddHttpResult> {
      throw new Aria2Error("rpc_error", "qBittorrent 仅用于 BT 磁力下载，HTTP 直链需配置 aria2");
    },

    async tellStatus(gid, signal): Promise<Aria2TaskStatus> {
      const hit = await resolveHash(gid, signal);
      return toTaskStatus(hit);
    },

    async listTasks(opts): Promise<Aria2ListResult> {
      const limit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 15)));
      const all = await fetchTorrents("?sort=added_on&reverse=true", opts?.signal);
      const active: Aria2TaskStatus[] = [];
      const waiting: Aria2TaskStatus[] = [];
      const stopped: Aria2TaskStatus[] = [];
      for (const raw of all) {
        const task = toTaskStatus(raw);
        if (task.status === "active") {
          active.push(task);
        } else if (task.status === "waiting") {
          if (waiting.length < limit) waiting.push(task);
        } else {
          if (stopped.length < limit) stopped.push(task);
        }
      }
      return { active, waiting, stopped };
    },

    async removeTask(gid, opts): Promise<Aria2RemoveResult> {
      const hit = await resolveHash(gid, opts?.signal);
      const hash = String(hit.hash || hit.infohash_v1 || "").toLowerCase();
      const body = new URLSearchParams({
        hashes: hash,
        deleteFiles: "false",
      });
      await apiRequest("/api/v2/torrents/delete", {
        method: "POST",
        body,
        signal: opts?.signal,
      });
      return { gid: hash, removed: true };
    },
  };
}

export interface CompositeDownloadClients {
  readonly qbittorrent?: Aria2Client;
  readonly aria2?: Aria2Client;
}

/** 复合下载器：磁力优先 qBittorrent（回落 aria2），HTTP 直链走 aria2，查询/列表/删除双端无缝聚合。 */
export function createCompositeDownloadClient(clients: CompositeDownloadClients): Aria2Client {
  const { qbittorrent, aria2 } = clients;
  if (!qbittorrent && !aria2) {
    throw new Aria2Error("rpc_error", "未配置任何下载后端（qBittorrent 或 aria2）");
  }

  return {
    async addMagnet(uri, opts) {
      if (qbittorrent) return qbittorrent.addMagnet(uri, opts);
      return aria2!.addMagnet(uri, opts);
    },

    async addHttpUrl(url, opts) {
      if (aria2) return aria2.addHttpUrl(url, opts);
      throw new Aria2Error("rpc_error", "未配置 aria2，暂不支持 HTTP/HTTPS 直链下载");
    },

    async tellStatus(gid, signal) {
      const trimmed = gid.trim();
      if (qbittorrent && HASH40_RE.test(trimmed)) return qbittorrent.tellStatus(trimmed, signal);
      if (aria2 && ARIA2_GID_RE.test(trimmed)) return aria2.tellStatus(trimmed, signal);
      if (qbittorrent && aria2) {
        try {
          return await qbittorrent.tellStatus(trimmed, signal);
        } catch {
          return aria2.tellStatus(trimmed, signal);
        }
      }
      return (qbittorrent ?? aria2)!.tellStatus(trimmed, signal);
    },

    async listTasks(opts) {
      const backends = [qbittorrent, aria2].filter((c): c is Aria2Client => Boolean(c));
      if (backends.length === 1) return backends[0]!.listTasks(opts);
      const settled = await Promise.allSettled(backends.map((b) => b.listTasks(opts)));
      const ok = settled.filter((r): r is PromiseFulfilledResult<Aria2ListResult> => r.status === "fulfilled");
      if (ok.length === 0) {
        const firstErr = settled.find((r): r is PromiseRejectedResult => r.status === "rejected")?.reason;
        throw firstErr instanceof Error ? firstErr : new Aria2Error("rpc_error", "下载队列查询失败");
      }
      const limit = Math.max(1, Math.min(100, Math.trunc(opts?.limit ?? 15)));
      return {
        active: ok.flatMap((r) => r.value.active),
        waiting: ok.flatMap((r) => r.value.waiting).slice(0, limit),
        stopped: ok.flatMap((r) => r.value.stopped).slice(0, limit),
      };
    },

    async removeTask(gid, opts) {
      const trimmed = gid.trim();
      if (qbittorrent && HASH40_RE.test(trimmed)) return qbittorrent.removeTask(trimmed, opts);
      if (aria2 && ARIA2_GID_RE.test(trimmed)) return aria2.removeTask(trimmed, opts);
      if (qbittorrent && aria2) {
        try {
          return await qbittorrent.removeTask(trimmed, opts);
        } catch {
          return aria2.removeTask(trimmed, opts);
        }
      }
      return (qbittorrent ?? aria2)!.removeTask(trimmed, opts);
    },
  };
}

export interface ResolvedDownloadBackends {
  readonly configured: boolean;
  readonly aria2?: Aria2Config;
  readonly qbittorrent?: QBittorrentConfig;
  readonly defaultDownloadDir?: string;
  readonly secrets: readonly string[];
  readonly createClient: () => Aria2Client | undefined;
}

/** 统一解析双后端配置（qBittorrent + aria2），任一就绪即可用。 */
export function resolveDownloadBackends(env: NodeJS.ProcessEnv = process.env): ResolvedDownloadBackends {
  const qbittorrent = resolveQBittorrentConfig(env);
  const aria2 = resolveAria2Config(env);
  const secrets = [qbittorrent?.password, aria2?.secret].filter((s): s is string => Boolean(s));
  const defaultDownloadDir = qbittorrent?.downloadDir ?? aria2?.downloadDir;
  return {
    configured: Boolean(qbittorrent || aria2),
    ...(aria2 ? { aria2 } : {}),
    ...(qbittorrent ? { qbittorrent } : {}),
    ...(defaultDownloadDir ? { defaultDownloadDir } : {}),
    secrets,
    createClient: () => {
      if (!qbittorrent && !aria2) return undefined;
      return createCompositeDownloadClient({
        ...(qbittorrent ? { qbittorrent: createQBittorrentClient(qbittorrent) } : {}),
        ...(aria2 ? { aria2: createAria2Client(aria2) } : {}),
      });
    },
  };
}
