import { timingSafeEqual } from "node:crypto";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const TEXT_ENCODER = new TextEncoder();

export interface SidecarTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export const DEFAULT_SIDECAR_TIMERS: SidecarTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export const hasPngMagic = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= PNG_MAGIC.byteLength && PNG_MAGIC.every((v, i) => bytes[i] === v);

export function verifyBearerToken(authHeader: string | undefined, expected: string): boolean {
  if (!expected || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const a = TEXT_ENCODER.encode(authHeader.slice("Bearer ".length));
  const b = TEXT_ENCODER.encode(expected);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}
