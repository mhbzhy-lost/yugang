/**
 * aria2 JSON-RPC 2.0 客户端（fail-closed、双层磁力校验、infoHash 去重与密钥脱敏）。
 *
 * - `ARIA2_RPC_URL` 与 `ARIA2_RPC_SECRET` 均非空才视为已配置；
 * - `addMagnet` 内部再次经 `normalizeMagnetUri` 校验，硬拒绝 http/https/file 等非磁力 scheme；
 * - `addHttpUrl` 内部再次经 `normalizeDirectDownloadUrl` + `sanitizeDownloadFilename` 纵深防御，按 URL 去重；
 * - 进程内按 `infoHash` 互斥串行化并发 `addMagnet`，并先查 `tellActive` + `tellWaiting` 去重；
 * - 所有错误文案均经 `cleanUpstreamText(msg, [config.secret], 300)` 抹除密钥字面量。
 */
import { posix } from "node:path";
import { isBlockedSystemRoot } from "../fish-config-download.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import { normalizeDirectDownloadUrl, sanitizeDownloadFilename } from "./direct-link.ts";
import { normalizeMagnetUri } from "./magnet.ts";

export interface Aria2Config {
  readonly rpcUrl: string;
  readonly secret: string;
  readonly downloadDir?: string;
}

export interface Aria2TaskStatus {
  readonly gid: string;
  readonly status: "active" | "waiting" | "paused" | "error" | "complete" | "removed" | string;
  readonly name: string;
  readonly infoHash?: string;
  readonly totalLength: number;
  readonly completedLength: number;
  readonly downloadSpeed: number;
  readonly uploadSpeed: number;
  readonly connections: number;
  readonly numSeeders?: number;
  readonly progressPercent: number;
  readonly dir?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly followedBy?: readonly string[];
}

export interface Aria2AddResult {
  readonly gid: string;
  readonly infoHash: string;
  readonly displayName?: string;
  readonly duplicate: boolean;
  readonly status?: string;
  readonly dir?: string;
}

export interface Aria2ListResult {
  readonly active: readonly Aria2TaskStatus[];
  readonly waiting: readonly Aria2TaskStatus[];
  readonly stopped: readonly Aria2TaskStatus[];
}

export interface Aria2AddHttpResult {
  readonly gid: string;
  readonly url: string;
  readonly filename?: string;
  readonly duplicate: boolean;
  readonly status?: string;
  readonly dir?: string;
}

export interface Aria2RemoveResult {
  readonly gid: string;
  readonly removed: boolean;
}

export type Aria2ErrorCode =
  | "invalid_magnet"
  | "invalid_url"
  | "invalid_filename"
  | "invalid_gid"
  | "auth_failed"
  | "rpc_error"
  | "network_error"
  | "timeout"
  | "aborted";

export class Aria2Error extends Error {
  readonly code: Aria2ErrorCode;

  constructor(code: Aria2ErrorCode, message: string) {
    super(message);
    this.name = "Aria2Error";
    this.code = code;
  }
}

export interface Aria2Client {
  addMagnet(uri: string, opts?: { dir?: string; signal?: AbortSignal }): Promise<Aria2AddResult>;
  addHttpUrl(url: string, opts?: { filename?: string; dir?: string; signal?: AbortSignal }): Promise<Aria2AddHttpResult>;
  tellStatus(gid: string, signal?: AbortSignal): Promise<Aria2TaskStatus>;
  listTasks(opts?: { limit?: number; signal?: AbortSignal }): Promise<Aria2ListResult>;
  removeTask(gid: string, opts?: { force?: boolean; signal?: AbortSignal }): Promise<Aria2RemoveResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const GID_RE = /^[0-9a-f]{16}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

const ARIA2_STATUS_KEYS = [
  "gid",
  "status",
  "infoHash",
  "totalLength",
  "completedLength",
  "downloadSpeed",
  "uploadSpeed",
  "connections",
  "numSeeders",
  "dir",
  "errorCode",
  "errorMessage",
  "followedBy",
  "bittorrent",
  "files",
] as const;

function sanitizeEnvDownloadDir(raw: string | undefined): string | undefined {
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

/** 从环境变量解析 aria2 配置；缺 URL 或缺 secret 一律返回 undefined（fail-closed）。 */
export function resolveAria2Config(env: NodeJS.ProcessEnv = process.env): Aria2Config | undefined {
  const rpcUrl = env.ARIA2_RPC_URL?.trim();
  const secret = env.ARIA2_RPC_SECRET?.trim();
  if (!rpcUrl || !secret) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const downloadDir = sanitizeEnvDownloadDir(env.ARIA2_DOWNLOAD_DIR);
  return {
    rpcUrl,
    secret,
    ...(downloadDir ? { downloadDir } : {}),
  };
}

/** 格式化字节数为人类可读字符串。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(value)} B`;
  return idx >= 3 ? `${value.toFixed(2)} ${units[idx]}` : `${value.toFixed(1)} ${units[idx]}`;
}

function toNumber(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function extractTaskName(raw: Record<string, unknown>, secret: string): string {
  const bt = raw.bittorrent as { info?: { name?: unknown } } | undefined;
  const btName = typeof bt?.info?.name === "string" ? bt.info.name : "";
  if (btName) return cleanUpstreamText(btName, [secret], 180) || btName;
  const files = Array.isArray(raw.files) ? (raw.files as Array<{ path?: unknown }>) : [];
  const firstPath = typeof files[0]?.path === "string" ? files[0].path : "";
  if (firstPath) {
    const base = posix.basename(firstPath);
    if (base) return cleanUpstreamText(base, [secret], 180) || base;
  }
  const hash = typeof raw.infoHash === "string" ? raw.infoHash.toLowerCase() : "";
  return hash ? `[METADATA] ${hash.slice(0, 12)}` : String(raw.gid ?? "unknown");
}

function parseTaskStatus(raw: unknown, secret: string): Aria2TaskStatus {
  const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const totalLength = toNumber(rec.totalLength);
  const completedLength = toNumber(rec.completedLength);
  const progressPercent = totalLength > 0 ? Math.min(100, Math.round((completedLength / totalLength) * 1000) / 10) : 0;
  const errorMessage = typeof rec.errorMessage === "string" && rec.errorMessage
    ? cleanUpstreamText(rec.errorMessage, [secret], 240)
    : undefined;
  const numSeeders = rec.numSeeders !== undefined ? toNumber(rec.numSeeders) : undefined;
  const followedBy = Array.isArray(rec.followedBy)
    ? rec.followedBy.filter((g): g is string => typeof g === "string" && GID_RE.test(g)).map((g) => g.toLowerCase())
    : undefined;
  return {
    gid: typeof rec.gid === "string" ? rec.gid : "",
    status: typeof rec.status === "string" ? rec.status : "unknown",
    name: extractTaskName(rec, secret),
    ...(typeof rec.infoHash === "string" && rec.infoHash ? { infoHash: rec.infoHash.toLowerCase() } : {}),
    totalLength,
    completedLength,
    downloadSpeed: toNumber(rec.downloadSpeed),
    uploadSpeed: toNumber(rec.uploadSpeed),
    connections: toNumber(rec.connections),
    ...(numSeeders !== undefined ? { numSeeders } : {}),
    progressPercent,
    ...(typeof rec.dir === "string" && rec.dir ? { dir: rec.dir } : {}),
    ...(typeof rec.errorCode === "string" && rec.errorCode && rec.errorCode !== "0" ? { errorCode: rec.errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(followedBy && followedBy.length > 0 ? { followedBy } : {}),
  };
}

function assertValidGid(gid: string): string {
  const trimmed = gid.trim();
  if (!GID_RE.test(trimmed)) {
    throw new Aria2Error("invalid_gid", "无效的 aria2 GID（须为 16 位十六进制字符）");
  }
  return trimmed.toLowerCase();
}

export function createAria2Client(
  config: Aria2Config,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Aria2Client {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = `token:${config.secret}`;
  let seq = 0;
  const hashLocks = new Map<string, Promise<unknown>>();

  const redact = (msg: string): string => cleanUpstreamText(msg, [config.secret], 300) || "aria2 请求失败";

  function unwrapMulticallItem(entry: unknown): unknown[] {
    if (Array.isArray(entry) && Array.isArray(entry[0])) return entry[0];
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const rawMsg =
        typeof rec.faultString === "string"
          ? rec.faultString
          : typeof rec.message === "string"
            ? rec.message
            : JSON.stringify(rec);
      const rawCode = rec.faultCode ?? rec.code;
      const isAuth =
        rawCode === 1 || /unauthorized|secret|auth/i.test(rawMsg);
      const code: Aria2ErrorCode = isAuth ? "auth_failed" : "rpc_error";
      throw new Aria2Error(code, `aria2 multicall 错误：${redact(rawMsg)}`);
    }
    throw new Aria2Error("rpc_error", "aria2 multicall 返回格式异常");
  }

  async function removeSingleGid(validGid: string, force: boolean, signal?: AbortSignal): Promise<void> {
    const method = force ? "aria2.forceRemove" : "aria2.remove";
    try {
      await rpc<string>(method, [token, validGid], signal);
    } catch (err) {
      if (err instanceof Aria2Error && err.code === "rpc_error" && /not found/i.test(err.message)) {
        await rpc<string>("aria2.removeDownloadResult", [token, validGid], signal);
        return;
      }
      throw err;
    }
  }

  async function withHashLock<T>(infoHash: string, fn: () => Promise<T>): Promise<T> {
    const prev = hashLocks.get(infoHash) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    hashLocks.set(infoHash, next);
    try {
      return await next;
    } finally {
      if (hashLocks.get(infoHash) === next) hashLocks.delete(infoHash);
    }
  }

  async function rpc<T>(method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
    const id = `yugang-${++seq}`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let res: Response;
    try {
      res = await doFetch(config.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) throw new Aria2Error("aborted", "aria2 请求已取消");
      if (timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
        throw new Aria2Error("timeout", `aria2 RPC 超时（${timeoutMs}ms）`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Aria2Error("network_error", `aria2 网络错误：${redact(msg)}`);
    }

    if (!res.ok) {
      let bodyText = "";
      try {
        bodyText = await res.text();
      } catch {
        // ignore
      }
      const code: Aria2ErrorCode = res.status === 401 || res.status === 403 ? "auth_failed" : "rpc_error";
      throw new Aria2Error(code, `aria2 HTTP ${res.status}：${redact(bodyText || res.statusText)}`);
    }

    let payload: { result?: T; error?: { code?: number; message?: string } };
    try {
      payload = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Aria2Error("rpc_error", `aria2 响应 JSON 解析失败：${redact(msg)}`);
    }

    if (payload.error) {
      const msg = redact(payload.error.message ?? `error code ${payload.error.code ?? "unknown"}`);
      const code: Aria2ErrorCode = /unauthorized/i.test(payload.error.message ?? "") ? "auth_failed" : "rpc_error";
      throw new Aria2Error(code, `aria2 RPC 错误：${msg}`);
    }
    return payload.result as T;
  }

  const fetchQueueRaw = async (signal?: AbortSignal): Promise<Record<string, unknown>[]> => {
    const queued = await rpc<unknown[]>("system.multicall", [
      [
        { methodName: "aria2.tellActive", params: [token, [...ARIA2_STATUS_KEYS]] },
        { methodName: "aria2.tellWaiting", params: [token, 0, 1000, [...ARIA2_STATUS_KEYS]] },
      ],
    ], signal);
    return [...unwrapMulticallItem(queued?.[0]), ...unwrapMulticallItem(queued?.[1])] as Record<string, unknown>[];
  };

  return {
    async addMagnet(uri, addOpts) {
      const parsed = normalizeMagnetUri(uri);
      if (!parsed) {
        throw new Aria2Error("invalid_magnet", "仅支持合法的 BitTorrent v1 magnet:?xt=urn:btih: 磁力链接");
      }

      return withHashLock(parsed.infoHash, async () => {
        const existing = (await fetchQueueRaw(addOpts?.signal))
          .map((item) => parseTaskStatus(item, config.secret))
          .find((task) => task.infoHash === parsed.infoHash);

        if (existing) {
          return {
            gid: existing.gid,
            infoHash: parsed.infoHash,
            ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
            duplicate: true,
            status: existing.status,
            ...(existing.dir ? { dir: existing.dir } : {}),
          };
        }

        const effectiveDir = addOpts?.dir ?? config.downloadDir;
        const rpcOpts: Record<string, string> = {};
        if (effectiveDir) rpcOpts.dir = effectiveDir;
        const gid = await rpc<string>(
          "aria2.addUri",
          [token, [parsed.uri], ...(Object.keys(rpcOpts).length > 0 ? [rpcOpts] : [])],
          addOpts?.signal,
        );
        return {
          gid,
          infoHash: parsed.infoHash,
          ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
          duplicate: false,
          ...(effectiveDir ? { dir: effectiveDir } : {}),
        };
      });
    },

    async addHttpUrl(url, addOpts) {
      const normalized = normalizeDirectDownloadUrl(url);
      if (!normalized) throw new Aria2Error("invalid_url", "直链地址非法：仅支持公网 http/https 直链，禁止内网地址与内嵌凭据");
      const filename = addOpts?.filename === undefined ? undefined : sanitizeDownloadFilename(addOpts.filename);
      if (filename === null) throw new Aria2Error("invalid_filename", "保存文件名非法（须为不含路径分隔符与控制字符的单段文件名）");

      return withHashLock(`url:${normalized.url}`, async () => {
        const existingRaw = (await fetchQueueRaw(addOpts?.signal)).find((item) =>
          Array.isArray(item.files) && (item.files as Array<{ uris?: Array<{ uri?: unknown }> }>).some((f) =>
            Array.isArray(f.uris) && f.uris.some((u) => typeof u.uri === "string" && u.uri === normalized.url)));
        if (existingRaw) {
          const existing = parseTaskStatus(existingRaw, config.secret);
          return { gid: existing.gid, url: normalized.url, duplicate: true, status: existing.status, ...(existing.dir ? { dir: existing.dir } : {}) };
        }

        const effectiveDir = addOpts?.dir ?? config.downloadDir;
        const rpcOpts: Record<string, string> = {};
        if (effectiveDir) rpcOpts.dir = effectiveDir;
        if (filename) rpcOpts.out = filename;
        const gid = await rpc<string>(
          "aria2.addUri",
          [token, [normalized.url], ...(Object.keys(rpcOpts).length > 0 ? [rpcOpts] : [])],
          addOpts?.signal,
        );
        return {
          gid,
          url: normalized.url,
          ...(filename ? { filename } : {}),
          duplicate: false,
          ...(effectiveDir ? { dir: effectiveDir } : {}),
        };
      });
    },

    async tellStatus(gid, signal) {
      let currentGid = assertValidGid(gid);
      const seen = new Set<string>([currentGid]);
      let status = parseTaskStatus(
        await rpc<unknown>("aria2.tellStatus", [token, currentGid, [...ARIA2_STATUS_KEYS]], signal),
        config.secret,
      );
      for (let hop = 0; hop < 2; hop += 1) {
        const nextGid = status.status === "complete" ? status.followedBy?.[0] : undefined;
        if (!nextGid || seen.has(nextGid)) break;
        seen.add(nextGid);
        currentGid = nextGid;
        status = parseTaskStatus(
          await rpc<unknown>("aria2.tellStatus", [token, currentGid, [...ARIA2_STATUS_KEYS]], signal),
          config.secret,
        );
      }
      return status;
    },

    async listTasks(listOpts) {
      const limit = Math.max(1, Math.min(30, Math.floor(listOpts?.limit ?? 15)));
      const result = await rpc<unknown[]>("system.multicall", [
        [
          { methodName: "aria2.tellActive", params: [token, [...ARIA2_STATUS_KEYS]] },
          { methodName: "aria2.tellWaiting", params: [token, 0, limit, [...ARIA2_STATUS_KEYS]] },
          { methodName: "aria2.tellStopped", params: [token, -1, limit, [...ARIA2_STATUS_KEYS]] },
        ],
      ], listOpts?.signal);
      return {
        active: unwrapMulticallItem(result?.[0]).map((item) => parseTaskStatus(item, config.secret)),
        waiting: unwrapMulticallItem(result?.[1]).slice(0, limit).map((item) => parseTaskStatus(item, config.secret)),
        stopped: unwrapMulticallItem(result?.[2]).slice(0, limit).map((item) => parseTaskStatus(item, config.secret)),
      };
    },

    async removeTask(gid, removeOpts) {
      const validGid = assertValidGid(gid);
      const force = removeOpts?.force === true;
      let followedGids: string[] = [];
      try {
        const info = parseTaskStatus(
          await rpc<unknown>("aria2.tellStatus", [token, validGid, [...ARIA2_STATUS_KEYS]], removeOpts?.signal),
          config.secret,
        );
        if (info.followedBy?.length) followedGids = [...info.followedBy];
      } catch {
        // Metadata/task lookup failure falls through to direct remove attempt.
      }
      for (const fg of followedGids) {
        if (fg !== validGid) {
          await removeSingleGid(fg, force, removeOpts?.signal);
        }
      }
      await removeSingleGid(validGid, force, removeOpts?.signal);
      return { gid: validGid, removed: true };
    },
  };
}
