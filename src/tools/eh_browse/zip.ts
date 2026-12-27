/**
 * 零依赖标准 ZIP（STORE）打包器 —— 只用 `node:zlib` 的 `crc32` 与 `Buffer`，不引任何第三方库。
 *
 * 为什么是 STORE（compression method = 0）而不是 DEFLATE：包里装的是 JPEG / PNG / WebP / GIF 原图，本身已是压缩格式，
 * 再 deflate 几乎不省体积却白烧 CPU；STORE 写入零 CPU，且与所有系统自带解压器、漫画阅读器（.cbz 就是改了后缀的 zip）
 * 100% 兼容。
 *
 * 产物结构（条目顺序 = 输入顺序，不排序、不建目录项）：
 *   [Local File Header + 文件名 + 数据] × N → [Central Directory Header + 文件名] × N → End of Central Directory Record
 * 文件名一律 UTF-8（general purpose bit flag 置 0x0800），不依赖解压方的系统代码页；时间戳取标准 DOS 时间。
 * 单卷体积由调用方（eh_browse `pack` 的 packMaxBytes 护栏）封顶在 32 位偏移以内，本模块不产 ZIP64、超限直接抛错。
 */
import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";

export interface StoreZipEntry {
  /** 包内文件名（相对根、不带目录亦可），UTF-8。 */
  readonly name: string;
  readonly data: Buffer;
}

export interface StoreZipEntrySize {
  readonly name: string;
  readonly byteLength: number;
}

export interface BuildStoreZipOptions {
  readonly now?: Date;
  /** 可选：提供非空密码时使用标准 PKWARE Traditional ZipCrypto（APPNOTE 6.1）逐条目加密。 */
  readonly password?: string;
}

export const ZIP_ENCRYPTION_HEADER_SIZE = 12;

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const LOCAL_FILE_HEADER_SIZE = 30;
const CENTRAL_DIR_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
/** 高字节 = 宿主系统（3 = Unix，让解压器按 external attrs 里的 Unix mode 还原权限），低字节 = PKZIP 2.0。 */
const VERSION_MADE_BY = (3 << 8) | 20;
const VERSION_NEEDED = 20;
const FLAGS_ENCRYPTED = 0x0001;
const FLAGS_UTF8 = 0x0800;
const METHOD_STORE = 0;
/** 普通文件 0644（存放在 external attrs 高 16 位）。 */
const EXTERNAL_ATTR_REGULAR_FILE_0644 = (0o100644 << 16) >>> 0;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

/** 避开易混淆字符（0/O/1/l/I）的 32 字符表，供单卷随机解压密码生成。 */
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** 生成易抄写的随机解压密码（默认 8 位小写字母+数字，避开 0/O/1/l/I）。 */
export function generateZipPassword(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += PASSWORD_ALPHABET[bytes[i]! % PASSWORD_ALPHABET.length]!;
  }
  return out;
}

/** 标准 IEEE CRC-32 单字节查表（PKWARE Traditional ZipCrypto 密钥迭代需要）。 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1);
    }
    table[n] = c;
  }
  return table;
})();

function crc32Byte(crc: number, byte: number): number {
  return ((crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]!) >>> 0;
}

function updateKeys(keys: [number, number, number], byte: number): void {
  keys[0] = crc32Byte(keys[0], byte);
  keys[1] = (Math.imul((keys[1] + (keys[0] & 0xff)) >>> 0, 134775813) + 1) >>> 0;
  keys[2] = crc32Byte(keys[2], (keys[1] >>> 24) & 0xff);
}

function decryptByte(keys: readonly [number, number, number]): number {
  const temp = ((keys[2] & 0xffff) | 2) >>> 0;
  return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
}

/**
 * 标准 PKWARE Traditional ZipCrypto 加密（APPNOTE 6.1）：
 * 产出 12 字节加密头（11 字节随机盐 + 1 字节 CRC-32 高位校验字节）+ 密文正文。
 * 兼容 Windows 资源管理器、macOS Finder / unzip、Linux unzip、iOS / Android 与 7-Zip / WinRAR。
 */
function zipCryptoEncrypt(data: Buffer, crc: number, passwordBytes: Buffer): Buffer {
  const keys: [number, number, number] = [0x12345678, 0x23456789, 0x34567890];
  for (let i = 0; i < passwordBytes.byteLength; i += 1) {
    updateKeys(keys, passwordBytes[i]!);
  }
  const out = Buffer.allocUnsafe(ZIP_ENCRYPTION_HEADER_SIZE + data.byteLength);
  const header = randomBytes(ZIP_ENCRYPTION_HEADER_SIZE);
  header[11] = (crc >>> 24) & 0xff;
  for (let i = 0; i < ZIP_ENCRYPTION_HEADER_SIZE; i += 1) {
    const plain = header[i]!;
    out[i] = plain ^ decryptByte(keys);
    updateKeys(keys, plain);
  }
  for (let i = 0; i < data.byteLength; i += 1) {
    const plain = data[i]!;
    out[ZIP_ENCRYPTION_HEADER_SIZE + i] = plain ^ decryptByte(keys);
    updateKeys(keys, plain);
  }
  return out;
}

/** 标准 DOS 日期时间（本地时区；年份夹紧到 1980–2107）。 */
export function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

/**
 * 精确计算 `buildStoreZip(entries)` 将产出的字节数：
 *   Σ(30 + 文件名字节数 + 数据 [+ 12 加密头]) + Σ(46 + 文件名字节数) + 22（EOCD）
 * 供抓页循环在入包前预判「加上这一页会不会超出单卷体积上限」。
 */
export function estimateStoreZipSize(
  entries: readonly StoreZipEntrySize[],
  opts?: { readonly encrypted?: boolean },
): number {
  const encOverhead = opts?.encrypted ? ZIP_ENCRYPTION_HEADER_SIZE : 0;
  let total = EOCD_SIZE;
  for (const entry of entries) {
    total += LOCAL_FILE_HEADER_SIZE + CENTRAL_DIR_HEADER_SIZE + 2 * Buffer.byteLength(entry.name, "utf8") + entry.byteLength + encOverhead;
  }
  return total;
}

/** 把条目按输入顺序打成标准 STORE 模式 ZIP（UTF-8 文件名、DOS 时间戳、CRC-32、无压缩；提供 password 时启用 ZipCrypto 加密）。 */
export function buildStoreZip(entries: readonly StoreZipEntry[], nowOrOpts: Date | BuildStoreZipOptions = new Date()): Buffer {
  const now = nowOrOpts instanceof Date ? nowOrOpts : (nowOrOpts.now ?? new Date());
  const password = nowOrOpts instanceof Date ? undefined : (nowOrOpts.password && nowOrOpts.password.length > 0 ? nowOrOpts.password : undefined);
  const encrypted = password !== undefined;
  const passwordBytes = encrypted ? Buffer.from(password, "utf8") : undefined;
  const flags = encrypted ? (FLAGS_UTF8 | FLAGS_ENCRYPTED) : FLAGS_UTF8;

  if (entries.length > MAX_UINT16) {
    throw new Error(`ZIP entry count over ${MAX_UINT16} (ZIP64 unsupported)`);
  }
  const names = entries.map((entry) => Buffer.from(entry.name, "utf8"));
  for (let i = 0; i < entries.length; i += 1) {
    if (names[i]!.byteLength > MAX_UINT16) throw new Error(`ZIP entry #${i} name over 65535 bytes`);
    if (entries[i]!.data.byteLength + (encrypted ? ZIP_ENCRYPTION_HEADER_SIZE : 0) > MAX_UINT32) {
      throw new Error(`ZIP entry #${i} over 4 GiB (ZIP64 unsupported)`);
    }
  }
  const checksums = entries.map((entry) => crc32(entry.data));
  const payloads = encrypted
    ? entries.map((entry, i) => zipCryptoEncrypt(entry.data, checksums[i]!, passwordBytes!))
    : entries.map((entry) => entry.data);
  const total = estimateStoreZipSize(
    entries.map((entry) => ({ name: entry.name, byteLength: entry.data.byteLength })),
    { encrypted },
  );
  if (total > MAX_UINT32) throw new Error(`ZIP total over 4 GiB (ZIP64 unsupported)`);

  const { time, date } = dosDateTime(now);
  const out = Buffer.allocUnsafe(total);
  let offset = 0;
  const localOffsets: number[] = [];

  // 1) Local File Header + 文件名 + 数据（加密时含 12 字节 ZipCrypto 头）
  for (let i = 0; i < entries.length; i += 1) {
    const rawLen = entries[i]!.data.byteLength;
    const payload = payloads[i]!;
    const name = names[i]!;
    localOffsets.push(offset);
    out.writeUInt32LE(LOCAL_FILE_HEADER_SIG, offset); offset += 4;
    out.writeUInt16LE(VERSION_NEEDED, offset); offset += 2;
    out.writeUInt16LE(flags, offset); offset += 2;
    out.writeUInt16LE(METHOD_STORE, offset); offset += 2;
    out.writeUInt16LE(time, offset); offset += 2;
    out.writeUInt16LE(date, offset); offset += 2;
    out.writeUInt32LE(checksums[i]!, offset); offset += 4;
    out.writeUInt32LE(payload.byteLength, offset); offset += 4;
    out.writeUInt32LE(rawLen, offset); offset += 4;
    out.writeUInt16LE(name.byteLength, offset); offset += 2;
    out.writeUInt16LE(0, offset); offset += 2; // extra field length
    name.copy(out, offset); offset += name.byteLength;
    offset += payload.copy(out, offset);
  }

  // 2) Central Directory Header + 文件名
  const centralStart = offset;
  for (let i = 0; i < entries.length; i += 1) {
    const rawLen = entries[i]!.data.byteLength;
    const payloadLen = payloads[i]!.byteLength;
    const name = names[i]!;
    out.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, offset); offset += 4;
    out.writeUInt16LE(VERSION_MADE_BY, offset); offset += 2;
    out.writeUInt16LE(VERSION_NEEDED, offset); offset += 2;
    out.writeUInt16LE(flags, offset); offset += 2;
    out.writeUInt16LE(METHOD_STORE, offset); offset += 2;
    out.writeUInt16LE(time, offset); offset += 2;
    out.writeUInt16LE(date, offset); offset += 2;
    out.writeUInt32LE(checksums[i]!, offset); offset += 4;
    out.writeUInt32LE(payloadLen, offset); offset += 4;
    out.writeUInt32LE(rawLen, offset); offset += 4;
    out.writeUInt16LE(name.byteLength, offset); offset += 2;
    out.writeUInt16LE(0, offset); offset += 2; // extra field length
    out.writeUInt16LE(0, offset); offset += 2; // file comment length
    out.writeUInt16LE(0, offset); offset += 2; // disk number start
    out.writeUInt16LE(0, offset); offset += 2; // internal file attributes
    out.writeUInt32LE(EXTERNAL_ATTR_REGULAR_FILE_0644, offset); offset += 4;
    out.writeUInt32LE(localOffsets[i]!, offset); offset += 4;
    name.copy(out, offset); offset += name.byteLength;
  }
  const centralSize = offset - centralStart;

  // 3) End of Central Directory Record
  out.writeUInt32LE(EOCD_SIG, offset); offset += 4;
  out.writeUInt16LE(0, offset); offset += 2; // number of this disk
  out.writeUInt16LE(0, offset); offset += 2; // disk where central directory starts
  out.writeUInt16LE(entries.length, offset); offset += 2;
  out.writeUInt16LE(entries.length, offset); offset += 2;
  out.writeUInt32LE(centralSize, offset); offset += 4;
  out.writeUInt32LE(centralStart, offset); offset += 4;
  out.writeUInt16LE(0, offset); offset += 2; // comment length

  if (offset !== total) throw new Error(`ZIP layout mismatch: wrote ${offset} bytes, estimated ${total}`);
  return out;
}
