import { open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { inflateSync } from "node:zlib";
import type { MediaCheckResult, MediaGuard, MediaKind } from "../domain/ports.ts";

export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
export const MAX_PNG_META_BYTES = 25 * 1024 * 1024;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_EXT_MIME: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};
const PROMPT_KEY_PRIORITY = ["parameters", "prompt", "positive_prompt", "comment", "description"];

function hasMemeInboxSegment(filePath: string): boolean {
  return filePath.split(/[\\/]+/).some((seg) => seg === "meme-inbox");
}

function isInsideRoot(target: string, root: string): boolean {
  return (
    target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
  );
}

async function resolveAllowedPath(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<{ ok: true; realPath: string; sizeBytes: number } | { ok: false; reason: string }> {
  if (hasMemeInboxSegment(filePath)) {
    return { ok: false, reason: "禁止访问 meme-inbox/ 目录" };
  }
  let targetReal: string;
  try {
    targetReal = await realpath(filePath);
  } catch {
    return { ok: false, reason: "文件不存在" };
  }
  if (hasMemeInboxSegment(targetReal)) {
    return { ok: false, reason: "禁止访问 meme-inbox/ 目录" };
  }
  let allowed = false;
  for (const root of allowedRoots) {
    try {
      const rootReal = await realpath(root);
      if (isInsideRoot(targetReal, rootReal)) {
        allowed = true;
        break;
      }
    } catch {
      // Skip non-existent root directory.
    }
  }
  if (!allowed) {
    return { ok: false, reason: "文件路径越界，不在允许目录内" };
  }
  const info = await stat(targetReal);
  if (!info.isFile()) {
    return { ok: false, reason: "目标不是普通文件" };
  }
  return { ok: true, realPath: targetReal, sizeBytes: info.size };
}

function matchBytes(buf: Buffer, offset: number, sig: readonly number[]): boolean {
  if (buf.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function matchAscii(buf: Buffer, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) return false;
  return buf.subarray(offset, offset + text.length).toString("ascii") === text;
}

function detectImageMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return "image/png";
  if (matchBytes(buf, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (matchAscii(buf, 0, "GIF87a") || matchAscii(buf, 0, "GIF89a")) return "image/gif";
  if (matchAscii(buf, 0, "RIFF") && matchAscii(buf, 8, "WEBP")) return "image/webp";
  return null;
}

function detectVoiceMime(buf: Buffer): string | null {
  if (matchAscii(buf, 0, "RIFF") && matchAscii(buf, 8, "WAVE")) return "audio/wav";
  if (
    matchAscii(buf, 0, "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0)
  ) {
    return "audio/mpeg";
  }
  if (matchAscii(buf, 0, "#!SILK_V3") || matchAscii(buf, 1, "#!SILK_V3")) return "audio/silk";
  if (matchAscii(buf, 0, "#!AMR")) return "audio/amr";
  return null;
}

function isValidUtf8Text(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function detectFileMime(buf: Buffer, ext: string): string | null {
  if (
    matchBytes(buf, 0, [0x50, 0x4b, 0x03, 0x04]) ||
    matchBytes(buf, 0, [0x50, 0x4b, 0x05, 0x06]) ||
    matchBytes(buf, 0, [0x50, 0x4b, 0x07, 0x08])
  ) {
    if (ext === ".cbz") return "application/vnd.comicbook+zip";
    return "application/zip";
  }
  if (matchBytes(buf, 0, [0x1f, 0x8b])) return "application/gzip";
  if (matchAscii(buf, 257, "ustar")) return "application/x-tar";
  if (matchAscii(buf, 0, "%PDF-")) return "application/pdf";
  const textMime = TEXT_EXT_MIME[ext];
  if (textMime && isValidUtf8Text(buf)) return textMime;
  return null;
}

function detectMime(buf: Buffer, kind: MediaKind, ext: string): string | null {
  if (kind === "image") return detectImageMime(buf);
  if (kind === "voice") return detectVoiceMime(buf);
  return detectFileMime(buf, ext);
}

function parsePngTextChunks(data: Buffer): Map<string, string> {
  const result = new Map<string, string>();
  let offset = 8;
  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + length;
    if (chunkEnd > data.length) break;
    const chunk = data.subarray(chunkStart, chunkEnd);
    if (type === "tEXt") {
      const nul = chunk.indexOf(0);
      if (nul > 0) {
        const key = chunk.subarray(0, nul).toString("latin1");
        const val = chunk.subarray(nul + 1).toString("utf8");
        result.set(key, val);
      }
    } else if (type === "iTXt") {
      const keyEnd = chunk.indexOf(0);
      if (keyEnd > 0 && keyEnd + 3 <= chunk.length) {
        const key = chunk.subarray(0, keyEnd).toString("latin1");
        const compFlag = chunk[keyEnd + 1] ?? 0;
        const compMethod = chunk[keyEnd + 2] ?? 0;
        const langEnd = chunk.indexOf(0, keyEnd + 3);
        const transEnd = langEnd === -1 ? -1 : chunk.indexOf(0, langEnd + 1);
        if (transEnd !== -1) {
          const textBytes = chunk.subarray(transEnd + 1);
          const decoded = compFlag === 1 && compMethod === 0 ? inflateSync(textBytes) : textBytes;
          result.set(key, decoded.toString("utf8"));
        }
      }
    } else if (type === "IEND") {
      break;
    }
    offset = chunkEnd + 4;
  }
  return result;
}

export async function extractPngMetadata(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<{ ok: true; prompt: string } | { ok: false; reason: string }> {
  const resolved = await resolveAllowedPath(filePath, allowedRoots);
  if (!resolved.ok) return resolved;
  if (resolved.sizeBytes > MAX_PNG_META_BYTES) {
    return { ok: false, reason: `PNG 文件超过 25 MiB 上限（${resolved.sizeBytes} 字节）` };
  }
  const buf = await readFile(resolved.realPath);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return { ok: false, reason: "文件不是有效的 PNG 图片" };
  }
  let chunks: Map<string, string>;
  try {
    chunks = parsePngTextChunks(buf);
  } catch {
    return { ok: false, reason: "PNG 文本元数据解压失败" };
  }
  if (chunks.size === 0) {
    return { ok: false, reason: "PNG 图片中没有找到文本元数据" };
  }
  const lowerMap = new Map<string, string>();
  for (const [k, v] of chunks) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const key of PROMPT_KEY_PRIORITY) {
    const val = lowerMap.get(key);
    if (val && val.trim().length > 0) return { ok: true, prompt: val };
  }
  const joined = [...chunks.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { ok: true, prompt: joined };
}

export class FileMediaGuard implements MediaGuard {
  private readonly allowedRoots: readonly string[];

  constructor(allowedRoots: readonly string[]) {
    this.allowedRoots = allowedRoots;
  }

  async verifyMedia(filePath: string, kind: MediaKind): Promise<MediaCheckResult> {
    const resolved = await resolveAllowedPath(filePath, this.allowedRoots);
    if (!resolved.ok) return resolved;
    if (resolved.sizeBytes > MAX_MEDIA_BYTES) {
      return { ok: false, reason: `文件超过 32 MiB 上限（${resolved.sizeBytes} 字节）` };
    }
    const readLen = Math.min(resolved.sizeBytes, kind === "file" ? 512 : 64);
    const header = Buffer.alloc(readLen);
    if (readLen > 0) {
      const fh = await open(resolved.realPath, "r");
      try {
        await fh.read(header, 0, readLen, 0);
      } finally {
        await fh.close();
      }
    }
    const ext = path.extname(resolved.realPath).toLowerCase();
    const mime = detectMime(header, kind, ext);
    if (!mime) {
      return { ok: false, reason: "文件头魔数与类型不符" };
    }
    return { ok: true, realPath: resolved.realPath, sizeBytes: resolved.sizeBytes, mime };
  }

  extractPngMeta(
    filePath: string,
  ): Promise<{ ok: true; prompt: string } | { ok: false; reason: string }> {
    return extractPngMetadata(filePath, this.allowedRoots);
  }
}
