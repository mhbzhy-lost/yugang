import { isEhSiteUrl } from "../domain/browser_policy.ts";
import { type CodingFailureCode, makeCodingIdempotencyKey } from "../domain/coding_policy.ts";
import { extractNormalizedUrls } from "../domain/egress_text_checks.ts";
import type { ModelToolCall, ModelToolSpec, OutboxStore } from "../domain/ports.ts";
import type { BrowserSidecarPort, DnsResolverPort, SandboxExecPort } from "../domain/ports_ext.ts";
import { type DnsFailureLimiter, validatePublicHttpUrl } from "../domain/ssrf_guard.ts";
import { verifyPublicUrlWithDns } from "./browser_runner.ts";

export const CODING_URL_WHITELIST_MAX = 40;
export const CODING_MEME_INBOX_RE = /(?:^|[\s"'=/\\])meme-inbox(?:[\s"'/\\]|$)/i;
export const CODING_BASE_TOOLS: readonly ModelToolSpec[] = [
  "read",
  "write",
  "edit",
  "grep",
  "bash",
  "search",
  "browser",
].map((name) => ({ name, description: name, parameters: { type: "object" } }));
export const CODING_LOOK_SPEC: ModelToolSpec = {
  name: "look",
  description: "look",
  parameters: { type: "object" },
};
export const strArg = (v: unknown, fb = ""): string => (typeof v === "string" ? v : fb);

export async function enqueueCodingPart(
  outboxStore: OutboxStore,
  sessionKey: string,
  baseIdempotencyKey: string,
  part: "lead" | "card" | "text",
  payload: Record<string, unknown>,
  nowMs: number,
  keys: string[],
): Promise<void> {
  const key = makeCodingIdempotencyKey(baseIdempotencyKey, part);
  await outboxStore.enqueue([
    {
      id: `${sessionKey}-${key}-${nowMs}`,
      sessionKey,
      idempotencyKey: key,
      payload,
      status: "pending",
      attempts: 0,
      createdAtMs: nowMs,
    },
  ]);
  keys.push(key);
}

export const isCodingAbort = (e: unknown, s?: AbortSignal): boolean =>
  Boolean(s?.aborted) || (e instanceof Error && e.name === "AbortError");

export const isCodingFenced = (p: string): boolean => {
  const n = p.trim().replaceAll("\\", "/");
  return (
    n.startsWith("/") || n.includes("..") || /^[a-zA-Z]:/.test(n) || CODING_MEME_INBOX_RE.test(n)
  );
};

export function classifyCodingFailure(e: unknown, s?: AbortSignal): CodingFailureCode {
  if (isCodingAbort(e, s)) return "aborted";
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  if (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    (e instanceof Error && e.name === "TimeoutError")
  )
    return "timeout";
  return msg.includes("max_steps") || msg.includes("max steps") ? "max_steps" : "internal";
}

export function splitCodingLead(raw: string): { lead?: string; body: string } {
  const t = raw.trim();
  const i = t.indexOf("\n\n");
  if (i <= 0) return { body: t };
  const [lead, body] = [t.slice(0, i).trim(), t.slice(i + 2).trim()];
  return lead && body ? { lead, body } : { body: t };
}

export function makeCodingBrowserRunId(nowMs: number, seq: number): string {
  const ts = Math.abs(Math.floor(nowMs)).toString(36).slice(-10);
  return `coding-${ts}-${seq.toString(36)}`;
}

export function appendAllowedUrls(target: string[], raw: string): void {
  for (const u of extractNormalizedUrls(raw)) {
    if (target.includes(u)) continue;
    if (target.length >= CODING_URL_WHITELIST_MAX) target.shift();
    target.push(u);
  }
}

export function filterDisallowedUrls(text: string, allowedUrls: readonly string[]): string {
  const allowed = new Set(allowedUrls);
  const found = extractNormalizedUrls(text);
  if (found.length === 0) return text;
  return text.replace(/https?:\/\/[^\s<>()[\]"']+/gi, (match) => {
    const norm = extractNormalizedUrls(match)[0];
    return norm && allowed.has(norm) ? match : "[链接已拦截]";
  });
}

export async function execCodingSandboxTool(
  call: ModelToolCall,
  sb: SandboxExecPort,
  sig?: AbortSignal,
): Promise<string | null> {
  const [a, n] = [call.args, call.name];
  const f = (p: string) => `路径越界或受围栏限制：${p}`;
  if (n === "read" || n === "write" || n === "edit") {
    const p = strArg(a.path);
    if (!p || isCodingFenced(p)) return f(p);
    sb.resolveSafePath(p);
    if (n === "read") return sb.readFile(p);
    if (n === "write") return sb.writeFile(p, strArg(a.content)).then(() => `已写入 ${p}`);
    return (await sb.editFile(p, strArg(a.target), strArg(a.replacement)))
      ? `已编辑 ${p}`
      : `未找到目标文本：${p}`;
  }
  if (n === "grep") {
    const d = typeof a.dir === "string" ? a.dir : undefined;
    if (d && isCodingFenced(d)) return f(d);
    if (CODING_MEME_INBOX_RE.test(strArg(a.pattern))) return f(strArg(a.pattern));
    return (await sb.grep(strArg(a.pattern), d)).join("\n");
  }
  if (n === "bash") {
    const command = strArg(a.command);
    if (CODING_MEME_INBOX_RE.test(command)) return f(command);
    const r = await sb.bash(command, sig ? { signal: sig } : undefined);
    return `exit=${r.exitCode}\n${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`;
  }
  return null;
}

export async function runGuardedCodingBrowserAction(opts: {
  browser: BrowserSidecarPort;
  runId: string;
  step: number;
  action: string;
  params: Record<string, unknown>;
  dns?: DnsResolverPort;
  dnsLimiter: DnsFailureLimiter;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  let resolvedIps: readonly string[] | undefined;
  let params = opts.params;
  if (opts.action === "navigate" || typeof opts.params.url === "string") {
    const url = typeof opts.params.url === "string" ? opts.params.url : "";
    if (!url) return { ok: false, error: "navigate 缺少合法 url 参数" };
    if (opts.dns) {
      const dnsCheck = await verifyPublicUrlWithDns(
        url,
        opts.dns,
        opts.dnsLimiter,
        opts.nowMs,
        true,
      );
      if (!dnsCheck.ok) return { ok: false, error: dnsCheck.reply };
      resolvedIps = dnsCheck.resolvedIps;
      params = { ...params, resolvedIps: [...dnsCheck.resolvedIps] };
    } else {
      const sc = validatePublicHttpUrl(url);
      if (!sc.ok) return { ok: false, error: sc.reason };
      if (isEhSiteUrl(sc.url)) return { ok: false, error: "禁止访问 EH 站点" };
    }
  }
  const res = await opts.browser.action({
    runId: opts.runId,
    action: opts.action,
    step: opts.step,
    params,
    ...(resolvedIps ? { resolvedIps } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return { ok: true, output: JSON.stringify(res) };
}
