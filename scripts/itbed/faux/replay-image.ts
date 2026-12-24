/**
 * faux NapCat 回放「上条出站图」纯逻辑（零 IO 副作用，可独立单测）：
 *   - 从 send_group_msg / send_private_msg 的参数里取会话键与 image 段原始字节（base64:// / file://，按魔数认扩展名）；
 *   - imageFromLastOutbound 的选项校验与有损 JPEG 重编码（sharp，用于端到端验证 dHash 感知指纹）。
 */
import { readFileSync } from "node:fs";
import { sniffImageMagic } from "../../../src/media/image-ops.ts";

const MAX_OUTBOUND_IMAGE_BYTES = 20 * 1024 * 1024;

export interface OutboundImage {
  bytes: Buffer;
  ext: string;
}

export type ImageFromLastOutbound = true | { jpegQuality?: number; resize?: number; filename?: string };

/** 会话键：群聊 `group:<id>`，私聊 `private:<id>`；拿不到则 null。 */
export function sessionKeyOf(params: Record<string, unknown>): string | null {
  const groupId = Number(params["group_id"]);
  if (Number.isFinite(groupId) && groupId > 0) return `group:${groupId}`;
  const userId = Number(params["user_id"]);
  if (Number.isFinite(userId) && userId > 0) return `private:${userId}`;
  return null;
}

/** 解析 image 段的 data.file：base64:// 优先，其次 file://（本地路径，仅限回放用）。失败返回 null。 */
export function decodeImageSegmentFile(file: string): OutboundImage | null {
  let bytes: Buffer;
  if (file.startsWith("base64://")) {
    const b64 = file.slice("base64://".length);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
    bytes = Buffer.from(b64, "base64");
  } else if (file.startsWith("file://")) {
    try {
      bytes = readFileSync(new URL(file));
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (bytes.length === 0 || bytes.length > MAX_OUTBOUND_IMAGE_BYTES) return null;
  const kind = sniffImageMagic(bytes);
  if (!kind || kind.convert) return null;
  return { bytes, ext: kind.ext };
}

/** 取出站参数里最后一张 image 段（没有则 null）。 */
export function extractOutboundImage(params: Record<string, unknown>): OutboundImage | null {
  const message = params["message"];
  if (!Array.isArray(message)) return null;
  let found: OutboundImage | null = null;
  for (const seg of message as Array<{ type?: string; data?: Record<string, unknown> }>) {
    if (seg?.type !== "image") continue;
    const decoded = decodeImageSegmentFile(String(seg.data?.["file"] ?? ""));
    if (decoded) found = decoded;
  }
  return found;
}

/** 校验 imageFromLastOutbound 选项；非法抛错（调用方回 HTTP 400）。 */
export function normalizeImageFromLastOutbound(raw: ImageFromLastOutbound): { jpegQuality?: number; resize?: number; filename?: string } {
  if (raw === true) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("imageFromLastOutbound 须为 true 或对象");
  const out: { jpegQuality?: number; resize?: number; filename?: string } = {};
  if (raw.jpegQuality !== undefined) {
    const q = Number(raw.jpegQuality);
    if (!Number.isInteger(q) || q < 1 || q > 100) throw new Error("imageFromLastOutbound.jpegQuality 须为 1-100 整数");
    out.jpegQuality = q;
  }
  if (raw.resize !== undefined) {
    const r = Number(raw.resize);
    if (!Number.isInteger(r) || r < 8 || r > 8192) throw new Error("imageFromLastOutbound.resize 须为 8-8192 整数");
    out.resize = r;
  }
  if (raw.filename !== undefined) {
    const name = String(raw.filename);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith(".")) {
      throw new Error("imageFromLastOutbound.filename 只允许字母数字 . _ -");
    }
    out.filename = name;
  }
  return out;
}

export function contentTypeOf(ext: string): string {
  switch (ext) {
    case "png": return "image/png";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    default: return "image/jpeg";
  }
}

/** 有损重编码：JPEG（可选质量）+ 可选等比缩放到宽 resize（fit inside）。无选项返回原图。 */
export async function reencodeOutboundImage(
  image: OutboundImage,
  opts: { jpegQuality?: number; resize?: number },
): Promise<{ bytes: Buffer; ext: string; contentType: string }> {
  if (opts.jpegQuality === undefined && opts.resize === undefined) {
    return { bytes: image.bytes, ext: image.ext, contentType: contentTypeOf(image.ext) };
  }
  const sharp = (await import("sharp")).default;
  let buf = image.bytes;
  if (opts.resize !== undefined) buf = await sharp(buf).resize(opts.resize, opts.resize, { fit: "inside" }).toBuffer();
  const bytes = await sharp(buf).jpeg({ quality: opts.jpegQuality ?? 85 }).toBuffer();
  return { bytes, ext: "jpg", contentType: "image/jpeg" };
}
