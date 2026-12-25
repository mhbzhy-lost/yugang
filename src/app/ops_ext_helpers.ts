import type { OpsExtEnvPort } from "../domain/ports_ext.ts";

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const parseObj = (raw: string): Record<string, unknown> | null => {
  try {
    const p: unknown = JSON.parse(raw);
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
};

export function keyOf(entry: unknown): string | null {
  if (typeof entry === "string" && entry.length > 0) return entry;
  if (!isObj(entry)) return null;
  for (const f of ["apiKey", "key", "token", "access"]) {
    if (typeof entry[f] === "string" && entry[f].length > 0) return entry[f];
  }
  return null;
}

export const loadAuth = (env: OpsExtEnvPort, path: string) => {
  const raw = env.readText(path);
  if (raw === null) return { map: {} as Record<string, unknown>, bad: false };
  const parsed = parseObj(raw);
  return parsed ? { map: parsed, bad: false } : { map: {} as Record<string, unknown>, bad: true };
};

export function extractTtsUrls(raw: string): string[] | null {
  const cfg = parseObj(raw);
  if (!cfg) return null;
  const list = Array.isArray(cfg.voices)
    ? cfg.voices
    : isObj(cfg.voices)
      ? Object.values(cfg.voices)
      : [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isObj(item) || typeof item.url !== "string") continue;
    const url = item.url.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

export const portOf = (url: string): string => {
  try {
    const u = new URL(url);
    return u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return "?";
  }
};

export async function probeOk(
  env: OpsExtEnvPort,
  url: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    return (await env.probeHttp(url, timeoutMs)).ok;
  } catch {
    return false;
  }
}
