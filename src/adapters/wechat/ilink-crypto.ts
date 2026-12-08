/**
 * 微信 iLink 协议的加密原语（多平台计划 Task 5）。
 *
 * CDN 媒体走 AES-128-ECB + PKCS7（与官方 SDK 2.4.10 `aes-ecb.ts` 逐字一致：node:crypto 的
 * aes-128-ecb 默认自动 PKCS7 填充）。aeskey 在协议里有三种形态，`decodeIlinkAesKey` 全认：
 *   - raw 16 字节的 base64（CDNMedia.aes_key 常见形态）
 *   - 32 位 hex 字符串的 base64（文件 / 语音 / 视频的 aes_key）
 *   - 32 位 hex 裸字符串（image_item.aeskey）
 *
 * 本模块零外部依赖、零网络、零日志，纯函数；密钥材料绝不出现在返回的字符串里（除 hex 形态本身）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from "node:crypto";

const AES_BLOCK = 16;
const KEY_BYTES = 16;

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`AES-128 密钥必须是 ${KEY_BYTES} 字节，实际 ${Buffer.isBuffer(key) ? key.length : typeof key}`);
  }
}

/** 解析协议里的 aeskey 字段为 16 字节原始密钥；形态不认直接抛错（fail closed，不猜）。 */
export function decodeIlinkAesKey(encoded: string): Buffer {
  const text = encoded.trim();
  if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, "hex");
  const decoded = Buffer.from(text, "base64");
  if (decoded.length === KEY_BYTES) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`aeskey 无法解析为 16 字节 AES 密钥（解码后 ${decoded.length} 字节）`);
}

/** AES-128-ECB + PKCS7 加密。 */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  assertKey(key);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** AES-128-ECB + PKCS7 解密；空密文或填充非法直接抛错。 */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  assertKey(key);
  if (ciphertext.length === 0 || ciphertext.length % AES_BLOCK !== 0) {
    throw new Error(`AES-ECB 密文长度必须是 ${AES_BLOCK} 的非零整数倍，实际 ${ciphertext.length}`);
  }
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** 明文经 AES-128-ECB/PKCS7 后的密文长度（整块则补一整块）。 */
export function aesEcbPaddedSize(plaintextSize: number): number {
  if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
    throw new Error(`明文长度非法：${plaintextSize}`);
  }
  return Math.floor(plaintextSize / AES_BLOCK) * AES_BLOCK + AES_BLOCK;
}

/** 生成一把新的 16 字节 AES-128 密钥（出站媒体上传用）。 */
export function generateAesKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

/** `X-WECHAT-UIN` 请求头：base64(十进制 uint32 字符串)，每次请求随机（官方 SDK 同口径）。 */
export function generateWechatUin(): string {
  return Buffer.from(String(randomInt(0, 2 ** 32)), "utf8").toString("base64");
}

/** 上传 filekey 签名：md5(filekey + 时间戳毫秒) 的 hex。 */
export function signUploadFileKey(fileKey: string, timestampMs: number): string {
  return createHash("md5").update(`${fileKey}${timestampMs}`).digest("hex");
}
