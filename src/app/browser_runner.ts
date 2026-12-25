import {
  type BrowserActionName,
  type BrowserHistoryItem,
  type BrowserTaskStartConfig,
  applyBrowserContextWindow,
  evaluateBrowserTaskStart,
  isEhSiteUrl,
  truncateBrowserObservation,
  validateBrowserActionRequest,
} from "../domain/browser_policy.ts";
import type { BrowserSidecarPort, DnsResolverPort } from "../domain/ports_ext.ts";
import { DnsFailureLimiter, isPrivateIp, validatePublicHttpUrl } from "../domain/ssrf_guard.ts";

export interface BrowserPlannedStep {
  done: boolean;
  action?: BrowserActionName;
  params?: Record<string, unknown>;
  summary?: string;
}

export interface BrowserStepContext {
  runId: string;
  step: number;
  maxSteps: number;
  task: string;
  startUrl?: string;
  observation: string;
  observationTruncated: boolean;
  history: readonly BrowserHistoryItem[];
  signal?: AbortSignal;
}

export interface BrowserRunnerDeps {
  sidecar: BrowserSidecarPort;
  dns: DnsResolverPort;
  dnsLimiter?: DnsFailureLimiter;
  getConfig: () => BrowserTaskStartConfig;
  nextStep: (ctx: BrowserStepContext) => Promise<BrowserPlannedStep>;
  generateRunId?: () => string;
  now?: () => number;
}

export interface BrowserRunInput {
  task: string;
  startUrl?: string;
  roundActive: boolean;
  roundCalls: number;
  signal?: AbortSignal;
}

export type BrowserRunResult =
  | {
      ok: true;
      runId: string;
      steps: number;
      summary: string;
      history: readonly BrowserHistoryItem[];
      roundCallsUsed: number;
    }
  | {
      ok: false;
      code: string;
      status: number;
      reply: string;
      runId?: string;
      roundCallsUsed: number;
    };

export type UrlSafetyResult =
  | { ok: true; url: string; hostname: string; resolvedIps: readonly string[] }
  | { ok: false; code: string; status: number; reply: string };

const EH_MSG =
  "startUrl 是 EH 站点，不能经普通浏览器打开：EH 画廊 / 阅读页只能由主鱼以 dispatch_research 的 mode: eh 派单；这里请改用 search 换其它来源";

function defaultRunId(nowMs: number, seq: number): string {
  const hex = Math.abs(Math.floor(nowMs)).toString(16).padStart(10, "0").slice(-10);
  return `br-${hex}-${seq.toString(16).padStart(4, "0")}`;
}

export async function verifyPublicUrlWithDns(
  rawUrl: string,
  dns: DnsResolverPort,
  limiter: DnsFailureLimiter,
  nowMs: number,
  rejectEh = true,
): Promise<UrlSafetyResult> {
  const staticCheck = validatePublicHttpUrl(rawUrl);
  if (!staticCheck.ok) {
    return { ok: false, code: staticCheck.code, status: 403, reply: staticCheck.reason };
  }
  if (rejectEh && isEhSiteUrl(staticCheck.url)) {
    return { ok: false, code: "eh_blocked", status: 403, reply: EH_MSG };
  }

  let ips: readonly string[];
  try {
    ips = await dns.lookup(staticCheck.hostname);
  } catch {
    const f = limiter.recordFailure(nowMs);
    return { ok: false, code: f.code, status: f.status, reply: `DNS 解析失败（${f.status}）` };
  }
  if (ips.length === 0) {
    const f = limiter.recordFailure(nowMs);
    return { ok: false, code: f.code, status: f.status, reply: `DNS 未返回地址（${f.status}）` };
  }
  for (const ip of ips) {
    if (isPrivateIp(ip)) {
      return {
        ok: false,
        code: "ssrf_resolved_private_ip",
        status: 403,
        reply: `域名解析到非公网地址，已拦截：${ip}`,
      };
    }
  }
  return { ok: true, url: staticCheck.url, hostname: staticCheck.hostname, resolvedIps: ips };
}

const pickStr = (obj: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
};

const statusForStartCode = (code: string): number => {
  if (code === "busy") return 409;
  if (code === "quota_exceeded") return 429;
  if (code === "invalid_task" || code === "invalid_url") return 400;
  return 403;
};

export class BrowserRunner {
  private readonly sidecar: BrowserSidecarPort;
  private readonly dns: DnsResolverPort;
  private readonly dnsLimiter: DnsFailureLimiter;
  private readonly getConfig: () => BrowserTaskStartConfig;
  private readonly nextStep: (ctx: BrowserStepContext) => Promise<BrowserPlannedStep>;
  private readonly generateRunId: () => string;
  private readonly now: () => number;
  private inFlight = false;
  private runSeq = 0;

  constructor(deps: BrowserRunnerDeps) {
    this.sidecar = deps.sidecar;
    this.dns = deps.dns;
    this.dnsLimiter = deps.dnsLimiter ?? new DnsFailureLimiter();
    this.getConfig = deps.getConfig;
    this.nextStep = deps.nextStep;
    this.now = deps.now ?? (() => Date.now());
    this.generateRunId =
      deps.generateRunId ??
      (() => {
        this.runSeq += 1;
        return defaultRunId(this.now(), this.runSeq);
      });
  }

  isBusy(): boolean {
    return this.inFlight;
  }

  async run(input: BrowserRunInput): Promise<BrowserRunResult> {
    const startDecision = evaluateBrowserTaskStart(
      input.startUrl !== undefined
        ? { task: input.task, startUrl: input.startUrl }
        : { task: input.task },
      this.getConfig(),
      { roundActive: input.roundActive, roundCalls: input.roundCalls, inFlight: this.inFlight },
    );
    if (!startDecision.allowed) {
      return {
        ok: false,
        code: startDecision.code,
        status: statusForStartCode(startDecision.code),
        reply: startDecision.reply,
        roundCallsUsed: input.roundCalls,
      };
    }

    // Synchronously claim single-flight lock before any await (DNS check, etc.).
    this.inFlight = true;
    const runId = this.generateRunId();
    let sidecarStarted = false;
    let roundCallsUsed = input.roundCalls;
    let history: BrowserHistoryItem[] = [];
    let lastObservation = "";
    let lastTruncated = false;
    let steps = 0;

    const safeAbort = async () => {
      if (!sidecarStarted) return;
      try {
        await this.sidecar.abort(runId);
      } catch {
        // Ignore stale_run (409) or transport errors during abort cleanup.
      }
    };

    try {
      let startResolvedIps: readonly string[] | undefined;
      if (input.startUrl !== undefined && input.startUrl.trim().length > 0) {
        const dnsCheck = await verifyPublicUrlWithDns(
          input.startUrl,
          this.dns,
          this.dnsLimiter,
          this.now(),
        );
        if (!dnsCheck.ok) {
          return { ...dnsCheck, roundCallsUsed: input.roundCalls };
        }
        startResolvedIps = dnsCheck.resolvedIps;
      }

      roundCallsUsed = input.roundCalls + 1;
      for (let step = 0; step < startDecision.maxSteps; step += 1) {
        if (input.signal?.aborted) {
          await safeAbort();
          return {
            ok: false,
            code: "aborted",
            status: 499,
            reply: "浏览器任务已中止",
            runId,
            roundCallsUsed,
          };
        }
        const planned = await this.nextStep({
          runId,
          step,
          maxSteps: startDecision.maxSteps,
          task: input.task,
          ...(input.startUrl !== undefined ? { startUrl: input.startUrl } : {}),
          observation: lastObservation,
          observationTruncated: lastTruncated,
          history,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        if (planned.done) {
          return {
            ok: true,
            runId,
            steps,
            summary: planned.summary ?? lastObservation,
            history,
            roundCallsUsed,
          };
        }
        const val = validateBrowserActionRequest({
          runId,
          action: planned.action,
          step,
          params: planned.params ?? {},
        });
        if (!val.ok) {
          return {
            ok: false,
            code: val.code,
            status: 400,
            reply: val.reason,
            runId,
            roundCallsUsed,
          };
        }
        let resolvedIps: readonly string[] | undefined = startResolvedIps;
        let actionParams = val.request.params;
        if (val.request.action === "navigate") {
          const navUrl = val.request.params.url;
          if (typeof navUrl !== "string") {
            return {
              ok: false,
              code: "invalid_url",
              status: 400,
              reply: "navigate 缺少合法 url 参数",
              runId,
              roundCallsUsed,
            };
          }
          const dnsCheck = await verifyPublicUrlWithDns(
            navUrl,
            this.dns,
            this.dnsLimiter,
            this.now(),
          );
          if (!dnsCheck.ok) return { ...dnsCheck, runId, roundCallsUsed };
          resolvedIps = dnsCheck.resolvedIps;
          actionParams = { ...val.request.params, resolvedIps: [...dnsCheck.resolvedIps] };
        }
        sidecarStarted = true;
        const rawResult = await this.sidecar.action({
          ...val.request,
          params: actionParams,
          ...(resolvedIps !== undefined ? { resolvedIps } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        steps += 1;
        const text = pickStr(rawResult, ["text", "content", "snapshot", "markdown", "title"]);
        const image = pickStr(rawResult, ["image", "screenshot", "pngBase64"]);
        const obs = truncateBrowserObservation(text ?? JSON.stringify(rawResult));
        lastObservation = obs.text;
        lastTruncated = obs.truncated;
        history = applyBrowserContextWindow([
          ...history,
          {
            step,
            action: val.request.action,
            ...(text !== undefined ? { text } : {}),
            ...(image !== undefined ? { image } : {}),
          },
        ]);
      }
      return { ok: true, runId, steps, summary: lastObservation, history, roundCallsUsed };
    } catch (err) {
      if (input.signal?.aborted) {
        await safeAbort();
        return {
          ok: false,
          code: "aborted",
          status: 499,
          reply: "浏览器任务已中止",
          runId,
          roundCallsUsed,
        };
      }
      const reply = err instanceof Error ? err.message : "浏览器侧车调用失败";
      return { ok: false, code: "sidecar_error", status: 502, reply, runId, roundCallsUsed };
    } finally {
      if (sidecarStarted) {
        try {
          await this.sidecar.close(runId);
        } catch {
          // Ignore close errors before releasing lock.
        }
      }
      this.inFlight = false;
    }
  }
}
