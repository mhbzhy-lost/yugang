import {
  CODING_EMPTY_OUTPUT_TEXT,
  CODING_RESET_TEXT,
  CODING_STATUS_EMOJI,
  CODING_USAGE_TEXT,
  type CodingAccessInput,
  type CodingConfig,
  type CodingFailureCode,
  type CodingStatusPhase,
  evaluateCodingAccess,
  formatCodingFailure,
  makeCodingIdempotencyKey,
  parseCodingCommand,
  scrubCodingObservation,
  shouldIdleReset,
} from "../domain/coding_policy.ts";
import { extractNormalizedUrls } from "../domain/egress_text_checks.ts";
import type {
  Clock,
  ModelClient,
  ModelMessage,
  ModelRequest,
  ModelToolCall,
  ModelToolSpec,
  OutboxStore,
} from "../domain/ports.ts";
import type {
  BrowserSidecarPort,
  RendererClientPort,
  SandboxExecPort,
} from "../domain/ports_ext.ts";

export const CODING_SEARCH_MAX_PER_TURN = 8;
export const CODING_BROWSER_MAX_STEPS_PER_TURN = 30;
export const CODING_LOOK_MAX_PER_TURN = 8;
export const CODING_DEFAULT_MAX_MODEL_STEPS = 12;

export interface CodingModelTarget
  extends Pick<ModelRequest, "provider" | "model" | "baseUrl" | "apiKey" | "api" | "proxy"> {
  supportsVision: boolean;
  maxSteps?: number;
}
export interface CodingStatusEvent {
  sessionKey: string;
  phase: CodingStatusPhase;
  emoji: string;
  messageId?: string;
}
export interface CodingInboundRequest extends CodingAccessInput {
  text: string;
  baseIdempotencyKey: string;
  sessionKey: string;
  messageId?: string;
  signal?: AbortSignal;
}
export interface CodingRunnerDeps {
  getConfig: () => CodingConfig;
  clock: Clock;
  outboxStore: OutboxStore;
  modelClient: ModelClient;
  resolveModel: () => CodingModelTarget | null;
  resolveSandboxRoot: (sessionKey: string, scopeId: string) => string;
  createSandbox: (sandboxRoot: string) => SandboxExecPort;
  search?: (query: string, signal?: AbortSignal) => Promise<string>;
  browser?: BrowserSidecarPort;
  look?: (sandboxRoot: string, ref: string, signal?: AbortSignal) => Promise<string>;
  renderer?: RendererClientPort;
  onStatusEmoji?: (event: CodingStatusEvent) => Promise<void> | void;
}
export interface CodingRunResult {
  handled: boolean;
  action: "ignored" | "silent" | "reply" | "reset" | "delivered" | "empty" | "failed";
  code?: "disabled" | "busy" | "cooldown" | CodingFailureCode;
  text?: string;
  sandboxRoot?: string;
  scopeId?: string;
  allowedUrls?: readonly string[];
  deliveredKeys?: readonly string[];
  toolNames?: readonly string[];
  statusPhases?: readonly CodingStatusPhase[];
}
interface SessionState {
  scopeSeq: number;
  scopeId: string;
  lastActiveMs: number;
  cooldownUntilMs: number;
  history: ModelMessage[];
}

const FENCE_RE = /(?:^|[/\\])meme-inbox(?:[/\\]|$)/i;
const mk = (name: string): ModelToolSpec => ({
  name,
  description: name,
  parameters: { type: "object" },
});
const BASE_TOOLS = ["read", "write", "edit", "grep", "bash", "search", "browser"].map(mk);
const LOOK_SPEC = mk("look");
const str = (v: unknown, fb = "") => (typeof v === "string" ? v : fb);
const isAbort = (e: unknown, s?: AbortSignal) =>
  Boolean(s?.aborted) || (e instanceof Error && e.name === "AbortError");
const isFenced = (p: string) => {
  const n = p.trim().replaceAll("\\", "/");
  return n.startsWith("/") || n.includes("..") || /^[a-zA-Z]:/.test(n) || FENCE_RE.test(n);
};

function classifyFailure(e: unknown, s?: AbortSignal): CodingFailureCode {
  if (isAbort(e, s)) return "aborted";
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  if (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    (e instanceof Error && e.name === "TimeoutError")
  )
    return "timeout";
  return msg.includes("max_steps") || msg.includes("max steps") ? "max_steps" : "internal";
}
function splitLead(raw: string): { lead?: string; body: string } {
  const t = raw.trim();
  const i = t.indexOf("\n\n");
  if (i <= 0) return { body: t };
  const lead = t.slice(0, i).trim();
  const body = t.slice(i + 2).trim();
  return lead && body ? { lead, body } : { body: t };
}
export class CodingRunner {
  private readonly deps: CodingRunnerDeps;
  private readonly sessions = new Map<string, SessionState>();
  private readonly inFlight = new Set<string>();
  constructor(deps: CodingRunnerDeps) {
    this.deps = deps;
  }
  getToolSpecs(supportsVision: boolean): ModelToolSpec[] {
    return supportsVision ? [...BASE_TOOLS] : [...BASE_TOOLS, LOOK_SPEC];
  }
  isSessionInFlight(sessionKey: string): boolean {
    return this.inFlight.has(sessionKey);
  }
  private getState(key: string): SessionState {
    const s = this.sessions.get(key) ?? {
      scopeSeq: 1,
      scopeId: `${key}-s1`,
      lastActiveMs: 0,
      cooldownUntilMs: 0,
      history: [],
    };
    this.sessions.set(key, s);
    return s;
  }
  private advance(key: string, s: SessionState): void {
    s.scopeSeq += 1;
    s.scopeId = `${key}-s${s.scopeSeq}`;
    s.history = [];
  }
  private async emit(req: CodingInboundRequest, p: CodingStatusPhase, out: CodingStatusPhase[]) {
    out.push(p);
    const { sessionKey, messageId } = req;
    const ev = {
      sessionKey,
      phase: p,
      emoji: CODING_STATUS_EMOJI[p],
      ...(messageId ? { messageId } : {}),
    };
    await Promise.resolve(this.deps.onStatusEmoji?.(ev)).catch(() => {});
  }
  private async send(
    req: CodingInboundRequest,
    part: "lead" | "card" | "text",
    payload: Record<string, unknown>,
    keys: string[],
  ) {
    const t = this.deps.clock.nowMs();
    const key = makeCodingIdempotencyKey(req.baseIdempotencyKey, part);
    await this.deps.outboxStore.enqueue([
      {
        id: `${req.sessionKey}-${key}-${t}`,
        sessionKey: req.sessionKey,
        idempotencyKey: key,
        payload,
        status: "pending",
        attempts: 0,
        createdAtMs: t,
      },
    ]);
    keys.push(key);
  }
  private async execTool(
    call: ModelToolCall,
    ctx: {
      root: string;
      sb: SandboxExecPort;
      cnt: Record<"search" | "browser" | "look", number>;
      urls: string[];
      sig?: AbortSignal;
    },
  ): Promise<string> {
    const { root, sb, cnt, urls, sig } = ctx;
    const [a, n] = [call.args, call.name];
    const f = (p: string) => scrubCodingObservation(`路径越界或受围栏限制：${p}`);
    let out = `未知工具：${n}`;
    try {
      if (n === "read" || n === "write" || n === "edit") {
        const p = str(a.path);
        if (!p || isFenced(p)) return f(p);
        sb.resolveSafePath(p);
        if (n === "read") out = await sb.readFile(p);
        else if (n === "write")
          out = await sb.writeFile(p, str(a.content)).then(() => `已写入 ${p}`);
        else
          out = (await sb.editFile(p, str(a.target), str(a.replacement)))
            ? `已编辑 ${p}`
            : `未找到目标文本：${p}`;
      } else if (n === "grep") {
        const d = typeof a.dir === "string" ? a.dir : undefined;
        if (d && isFenced(d)) return f(d);
        out = (await sb.grep(str(a.pattern), d)).join("\n");
      } else if (n === "bash") {
        const r = await sb.bash(str(a.command), sig ? { signal: sig } : undefined);
        out = `exit=${r.exitCode}\n${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`;
      } else if (n === "search") {
        if (cnt.search >= CODING_SEARCH_MAX_PER_TURN)
          return scrubCodingObservation(`search 单回合已达上限（${CODING_SEARCH_MAX_PER_TURN}）`);
        cnt.search += 1;
        out = this.deps.search ? await this.deps.search(str(a.query), sig) : "search 工具未配置";
      } else if (n === "browser") {
        if (cnt.browser >= CODING_BROWSER_MAX_STEPS_PER_TURN)
          return scrubCodingObservation(
            `browser 单回合动作步数已达上限（${CODING_BROWSER_MAX_STEPS_PER_TURN}）`,
          );
        cnt.browser += 1;
        const params = { ...((a.params ?? {}) as Record<string, unknown>), sandboxRoot: root };
        const act = {
          runId: str(a.runId, "coding-run-1"),
          action: str(a.action, "snapshot"),
          step: cnt.browser,
          params,
          ...(sig ? { signal: sig } : {}),
        };
        out = this.deps.browser
          ? JSON.stringify(await this.deps.browser.action(act))
          : "browser 工具未配置";
      } else if (n === "look") {
        if (cnt.look >= CODING_LOOK_MAX_PER_TURN)
          return scrubCodingObservation(`look 单回合已达上限（${CODING_LOOK_MAX_PER_TURN}）`);
        cnt.look += 1;
        const ref = str(a.ref);
        if (!ref || isFenced(ref)) return f(ref);
        out = this.deps.look ? await this.deps.look(root, ref, sig) : "look 未配置";
      }
    } catch (err) {
      if (isAbort(err, sig)) throw err;
      out = `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
    }
    const clean = scrubCodingObservation(out);
    for (const u of extractNormalizedUrls(clean)) if (!urls.includes(u)) urls.push(u);
    return clean;
  }

  async handle(req: CodingInboundRequest): Promise<CodingRunResult> {
    const parsed = parseCodingCommand(req.text);
    if (!parsed) return { handled: false, action: "ignored" };
    const nowMs = this.deps.clock.nowMs();
    const cfg = this.deps.getConfig();
    const st = this.getState(req.sessionKey);
    const access = evaluateCodingAccess(
      req,
      cfg,
      nowMs,
      st.cooldownUntilMs,
      this.inFlight.has(req.sessionKey),
    );
    if (access.action === "silent") return { handled: true, action: "silent" };
    if (access.action === "reply")
      return { handled: true, action: "reply", code: access.code, text: access.text };
    if (parsed.kind === "usage") return { handled: true, action: "reply", text: CODING_USAGE_TEXT };
    if (parsed.kind === "reset") {
      this.advance(req.sessionKey, st);
      st.lastActiveMs = nowMs;
      return { handled: true, action: "reset", text: CODING_RESET_TEXT, scopeId: st.scopeId };
    }

    const prevCd = st.cooldownUntilMs;
    if (!access.exemptCooldown) st.cooldownUntilMs = access.nextCooldownUntilMs;
    this.inFlight.add(req.sessionKey);
    const statusPhases: CodingStatusPhase[] = [];
    const deliveredKeys: string[] = [];
    const allowedUrls: string[] = [];
    const fail = async (
      code: CodingFailureCode,
      extra?: Partial<CodingRunResult>,
    ): Promise<CodingRunResult> => {
      if (!access.exemptCooldown) st.cooldownUntilMs = prevCd;
      await this.emit(req, "error", statusPhases);
      return {
        handled: true,
        action: "failed",
        code,
        text: formatCodingFailure(code),
        scopeId: st.scopeId,
        deliveredKeys,
        statusPhases,
        ...extra,
      };
    };

    try {
      if (st.lastActiveMs > 0 && shouldIdleReset(st.lastActiveMs, nowMs, cfg.idleResetMinutes))
        this.advance(req.sessionKey, st);
      st.lastActiveMs = nowMs;
      const sandboxRoot = this.deps.resolveSandboxRoot(req.sessionKey, st.scopeId);
      const model = this.deps.resolveModel();
      if (!model) return await fail("no_model", { sandboxRoot });

      const tools = this.getToolSpecs(model.supportsVision);
      const toolNames = tools.map((t) => t.name);
      const sandbox = this.deps.createSandbox(sandboxRoot);
      const cnt = { search: 0, browser: 0, look: 0 };
      const msgs: ModelMessage[] = [...st.history, { role: "user", content: parsed.prompt }];
      const { supportsVision: _sv, maxSteps = CODING_DEFAULT_MAX_MODEL_STEPS, ...mReq } = model;
      await this.emit(req, "thinking", statusPhases);

      let finalText: string | null = null;
      for (let i = 0; i < maxSteps; i += 1) {
        if (req.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        const resp = await this.deps.modelClient.complete({
          ...mReq,
          system: `coding sandbox root: ${sandboxRoot}`,
          messages: msgs,
          tools,
          ...(req.signal ? { signal: req.signal } : {}),
        });
        if (resp.toolCalls.length === 0) {
          finalText = resp.text;
          msgs.push({ role: "assistant", content: resp.text });
          break;
        }
        await this.emit(req, "tooling", statusPhases);
        msgs.push({ role: "assistant", content: resp.text, toolCalls: resp.toolCalls });
        for (const c of resp.toolCalls) {
          const ctx = {
            root: sandboxRoot,
            sb: sandbox,
            cnt,
            urls: allowedUrls,
            ...(req.signal ? { sig: req.signal } : {}),
          };
          msgs.push({ role: "tool", toolCallId: c.id, content: await this.execTool(c, ctx) });
        }
      }
      if (finalText === null)
        return await fail("max_steps", { sandboxRoot, allowedUrls, toolNames });

      const scrubbed = scrubCodingObservation(finalText).trim();
      const base = {
        handled: true,
        sandboxRoot,
        scopeId: st.scopeId,
        allowedUrls,
        toolNames,
        statusPhases,
      };
      if (!scrubbed) {
        st.history = msgs;
        await this.emit(req, "done", statusPhases);
        return { ...base, action: "empty", text: CODING_EMPTY_OUTPUT_TEXT };
      }
      const { lead, body } = splitLead(scrubbed);
      if (lead) await this.send(req, "lead", { kind: "coding_lead", text: lead }, deliveredKeys);
      await this.emit(req, "rendering", statusPhases);
      let rendered = false;
      if (this.deps.renderer) {
        try {
          const card = await this.deps.renderer.renderMarkdown(
            { markdown: body, theme: cfg.defaultTheme },
            req.signal,
          );
          await this.send(
            req,
            "card",
            { kind: "coding_card", ...card, theme: cfg.defaultTheme },
            deliveredKeys,
          );
          rendered = true;
        } catch (err) {
          if (isAbort(err, req.signal)) throw err;
        }
      }
      if (!rendered)
        await this.send(req, "text", { kind: "coding_text", text: body }, deliveredKeys);
      st.history = msgs;
      await this.emit(req, "done", statusPhases);
      return { ...base, action: "delivered", text: scrubbed, deliveredKeys };
    } catch (err) {
      return await fail(classifyFailure(err, req.signal));
    } finally {
      this.inFlight.delete(req.sessionKey);
    }
  }
}
