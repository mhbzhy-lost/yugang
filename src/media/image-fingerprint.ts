import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import sharp from "sharp";

sharp.cache(false);

export interface ImageFingerprint {
  sha256: string;
  dhash?: string;
}

const HEX64_RE = /^[0-9a-f]{16}$/i;
const DEFAULT_MAX_HAMMING = 5;
const SOLID_VARIANCE_THRESHOLD = 16;
const FILE_CACHE_MAX_ENTRIES = 256;
const FILE_CACHE_TTL_MS = 10 * 60_000;

interface CachedFingerprint {
  mtimeMs: number;
  size: number;
  at: number;
  fp: ImageFingerprint | undefined;
}

const fileCache = new Map<string, CachedFingerprint>();

function computeSha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function computeVariance(raw: Buffer): number {
  let sum = 0;
  for (let i = 0; i < raw.length; i++) sum += raw[i]!;
  const mean = sum / raw.length;
  let sq = 0;
  for (let i = 0; i < raw.length; i++) {
    const diff = raw[i]! - mean;
    sq += diff * diff;
  }
  return sq / raw.length;
}

function encodeDhash(raw: Buffer): string {
  let bits = 0n;
  for (let row = 0; row < 8; row++) {
    const offset = row * 9;
    for (let col = 0; col < 8; col++) {
      bits = (bits << 1n) | (raw[offset + col]! > raw[offset + col + 1]! ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export async function computeImageFingerprint(
  input: Buffer | string,
): Promise<ImageFingerprint | undefined> {
  let buf: Buffer;
  try {
    buf = typeof input === "string" ? await readFile(input) : input;
  } catch {
    return undefined;
  }
  if (!buf || buf.length === 0) return undefined;

  const sha256 = computeSha256(buf);
  let raw: Buffer;
  try {
    raw = await sharp(buf, { pages: 1, limitInputPixels: 25_000_000 })
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .removeAlpha()
      .grayscale()
      .resize(9, 8, { fit: "fill" })
      .raw()
      .toBuffer();
  } catch {
    return undefined;
  }

  if (raw.length !== 72) return { sha256 };
  if (computeVariance(raw) < SOLID_VARIANCE_THRESHOLD) {
    return { sha256 };
  }
  return { sha256, dhash: encodeDhash(raw) };
}

export async function computeImageFingerprintCached(
  filePath: string,
): Promise<ImageFingerprint | undefined> {
  let st: { mtimeMs: number; size: number };
  try {
    st = await stat(filePath);
  } catch {
    return undefined;
  }

  const now = Date.now();
  const cached = fileCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    now - cached.at < FILE_CACHE_TTL_MS
  ) {
    // LRU touch
    fileCache.delete(filePath);
    fileCache.set(filePath, cached);
    return cached.fp;
  }

  const fp = await computeImageFingerprint(filePath);
  fileCache.delete(filePath);
  fileCache.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    at: now,
    fp,
  });
  while (fileCache.size > FILE_CACHE_MAX_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest === undefined) break;
    fileCache.delete(oldest);
  }
  return fp;
}

export function hammingDistance64(aHex: string, bHex: string): number {
  if (!HEX64_RE.test(aHex) || !HEX64_RE.test(bHex)) return 64;
  let diff = BigInt(`0x${aHex}`) ^ BigInt(`0x${bHex}`);
  let count = 0;
  while (diff !== 0n) {
    diff &= diff - 1n;
    count++;
  }
  return count;
}

export function isSameImage(
  a: ImageFingerprint | undefined,
  b: ImageFingerprint | undefined,
  maxHamming = DEFAULT_MAX_HAMMING,
): boolean {
  if (!a || !b) return false;
  if (a.sha256 === b.sha256) return true;
  if (!a.dhash || !b.dhash) return false;
  return hammingDistance64(a.dhash, b.dhash) <= maxHamming;
}
