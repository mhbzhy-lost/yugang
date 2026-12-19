/**
 * QQ 头像安全缓存（消息截图专用，2026-12-19 Phase 2）。
 *
 * 头像是唯一需要宿主主动出网拉取的截图素材，走独立白名单内核 `downloadQqAvatarBytes`（仅 https + 443 +
 * 精确 q1.qlogo.cn + DNS 全量公网校验 + 连接固定 + ≤ 512 KiB + 单次 4s），与群图 / 语音 / 视频的 QQ 媒体白名单互不混用。
 *  - userId 只认纯数字：非法值零请求、零写盘（防把 `&`、路径片段拼进 URL 或文件名）；
 *  - 真实格式只看魔数（`sniffImageMagic`），仅接受 png / jpg / webp / gif，扩展名与 MIME 都由魔数决定，不信 URL；
 *  - 原子写盘（`.tmp.<pid>.<rand>` → rename）到 `AVATARS_MEDIA_ROOT/<userId>.<ext>`，TTL 24h 内复用不再出网；
 *  - 下载 / 校验 / 写盘任一失败静默返回 undefined，由渲染端画首字占位头像——头像永远不是截图失败的理由。
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { QQ_AVATAR_MAX_BYTES, downloadQqAvatarBytes } from "../media/video-download.ts";
import { sniffImageMagic } from "../media/image-ops.ts";

/** QQ 头像直链（s=100 即 100×100）。 */
export function QQ_AVATAR_URL(userId: string): string {
  return `https://q1.qlogo.cn/g?b=qq&nk=${userId}&s=100`;
}

export const AVATAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** 魔数扩展名 → dataURL MIME（与渲染端 DATA_URL_RE 允许的四种格式一致）。 */
export const AVATAR_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
});

const USER_ID_RE = /^\d{1,20}$/;
const EXTENSIONS = ["png", "jpg", "webp", "gif"] as const;

export type AvatarDownloader = (url: string, maxBytes: number, opts: { signal?: AbortSignal }) => Promise<Uint8Array>;

export interface AvatarCacheDeps {
  /** 头像缓存根目录（线上为 AVATARS_MEDIA_ROOT）。 */
  avatarRoot: string;
  /** 下载内核（线上为 downloadQqAvatarBytes；单测注入）。 */
  download?: AvatarDownloader;
  /** 时钟注入（TTL 判定）。 */
  now?: () => number;
}

/**
 * 读取某 userId 的头像 dataURL（`data:image/<真实 MIME>;base64,...`）。
 * 命中 24h 缓存直接返回；否则出网下载 → 魔数校验 → 原子落盘 → 返回。
 * 任何失败（非法 userId / 下载失败 / 超限 / 非图片 / 不支持格式 / 写盘异常）返回 undefined。
 */
export async function loadAvatarDataUrl(
  userId: string,
  deps: AvatarCacheDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const id = String(userId ?? "").trim();
  if (!USER_ID_RE.test(id)) return undefined;
  const root = deps.avatarRoot;
  const now = deps.now ?? Date.now;

  const cached = findCached(root, id);
  if (cached) {
    try {
      if (now() - statSync(cached).mtimeMs < AVATAR_CACHE_TTL_MS) {
        return toDataUrl(cached, extOf(cached));
      }
    } catch {
      // 读缓存失败（文件被清 / 权限）→ 当作未命中，走下载
    }
  }

  let bytes: Uint8Array;
  try {
    const download = deps.download ?? ((url, maxBytes, opts) => downloadQqAvatarBytes(url, maxBytes, { signal: opts.signal }));
    bytes = await download(QQ_AVATAR_URL(id), QQ_AVATAR_MAX_BYTES, { ...(signal ? { signal } : {}) });
  } catch {
    return undefined;
  }
  const magic = sniffImageMagic(bytes);
  if (!magic || magic.convert || !EXTENSIONS.some((ext) => ext === magic.ext)) return undefined;
  const ext = magic.ext;

  let tmp: string | undefined;
  try {
    mkdirSync(root, { recursive: true });
    const target = join(root, `${id}.${ext}`);
    tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o644 });
    renameSync(tmp, target);
    tmp = undefined;
    // 同一 userId 换了真实格式（如 jpg → webp）时顺手清掉旧扩展名残留，避免多份并存
    for (const other of EXTENSIONS) {
      if (other === ext) continue;
      const stale = join(root, `${id}.${other}`);
      try {
        if (existsSync(stale)) unlinkSync(stale);
      } catch {
        // 旧残留删不掉不影响本次结果
      }
    }
    return toDataUrl(target, ext);
  } catch {
    return undefined;
  } finally {
    if (tmp !== undefined) {
      try {
        unlinkSync(tmp);
      } catch {
        // 临时文件已不存在
      }
    }
  }
}

function findCached(root: string, id: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const ext of EXTENSIONS) {
    const name = `${id}.${ext}`;
    if (names.includes(name)) return join(root, name);
  }
  return undefined;
}

function extOf(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot >= 0 ? file.slice(dot + 1) : "png";
}

function toDataUrl(file: string, ext: string): string | undefined {
  const mime = AVATAR_MIME_BY_EXT[ext];
  if (!mime) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    if (size <= 0 || size > QQ_AVATAR_MAX_BYTES) return undefined;
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== size) return undefined;
    return `data:${mime};base64,${buf.subarray(0, off).toString("base64")}`;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 已关闭
      }
    }
  }
}
