/** Qwen-Image-2.1 画图：自然语言 prompt（非 danbooru）、可选参考图重绘；出图经 outbox 机械直发。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { enqueueOutbound, isQuoteForced, type OutboundPayload } from "../say-shared.ts";
import { ComfyExecutionFailed, ComfyBusy } from "../draw/comfy.ts";
import { runQwenDraw, RATIO_SIZES } from "./comfy.ts";

interface QwenDrawToolArgs {
  prompt: string;
  ratio?: string;
  resolution?: 1024 | 2048;
  fast?: boolean;
  ref?: string;
  seed?: number;
}

/** 按会话 → scopeKey 独立状态：pending 跨 scopeKey 会话级单飞，submitted / used 只在同一 scopeKey（轮 / 任务）内生效。 */
type RoundState = { scopeKey: string; pending: boolean; submitted: boolean; used: boolean };
const scopes = new ScopeStateTable<RoundState>();
const REF_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

class QwenDrawDisabledError extends Error{}

export interface QwenDrawKernelInput {
  args: QwenDrawToolArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 出站入队（主鱼 = enqueueOutbound(api, payload, context)；子代理收集后走自己的出口，不得直发）。 */
  send: (payload: OutboundPayload) => Promise<void>;
  signal?: AbortSignal;
}

/**
 * 参考图：只做路径安全校验 + 原样读字节（png/jpg/jpeg/webp 直传，ComfyUI LoadImage 原生支持，
 * 不做分辨率预算——2.1 的 TextEncodeQwenImage21 内部按 resolution 等比缩放）。
 */
function prepareRef(
  deps: ToolPackageDeps,
  legacyRoot: string,
  chatRoot: string | undefined,
  raw: string,
): { bytes: Buffer; ext: "png" | "jpg" | "jpeg" | "webp" } {
  const ref = raw.trim().replace(/^\[|\]$/g, "");
  const err = (message: string | undefined) => new Error(renderTemplate(message ?? "{{ref}}", { ref }));
  const normalized = ref.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  if (!["inbound/", "gen/"].some((prefix) => normalized.startsWith(prefix))) throw err(deps.prompts.messages["qwen_ref_outside"]);
  let real: string;
  if (chatRoot) {
    const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: legacyRoot, relPath: normalized });
    if (!resolved.ok) {
      throw err(resolved.reason === "missing" ? deps.prompts.messages["qwen_ref_missing"] : deps.prompts.messages["qwen_ref_outside"]);
    }
    real = resolved.real;
  } else {
    const realRoot = (() => { try { return realpathSync(legacyRoot); } catch { return legacyRoot; } })();
    const full = resolve(legacyRoot, ref);
    const rel = relative(legacyRoot, full).split(sep).join("/");
    if (!full.startsWith(legacyRoot + sep) || !["inbound/", "gen/"].some((prefix) => rel.startsWith(prefix))) throw err(deps.prompts.messages["qwen_ref_outside"]);
    try { real = realpathSync(full); } catch { throw err(deps.prompts.messages["qwen_ref_missing"]); }
    if (!real.startsWith(realRoot + sep)) throw err(deps.prompts.messages["qwen_ref_outside"]);
  }
  let st;
  try { st = statSync(real); } catch { throw err(deps.prompts.messages["qwen_ref_missing"]); }
  if (!st.isFile()) throw err(deps.prompts.messages["qwen_ref_missing"]);
  const ext = extname(real).toLowerCase().slice(1);
  if (!REF_EXTS.has(`.${ext}`)) throw err(deps.prompts.messages["qwen_ref_type"]);
  if (st.size > 20 * 1024 * 1024) throw err(deps.prompts.messages["qwen_ref_big"]);
  return { bytes: readFileSync(real), ext: ext as "png" | "jpg" | "jpeg" | "webp" };
}

/** qwen_draw 纯内核：资源闸、校验、draw_uncertain 禁重 POST 锁、出图与入队，全靠显式 scopeKey，不读 LiveDoc。 */
export async function execQwenDrawKernel({ args, scope, deps, send, signal }: QwenDrawKernelInput): Promise<KernelTextOutput> {
  const root = resolve(deps.mediaRoot);
  const convId = String(scope.conversationId);
  const chatKey = deps.chatKeyOf?.(convId) ?? deps.sessionScopeOf?.(convId)?.chatKey;
  const chatRoot = chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), chatKey) : undefined;
  const writeRoot = chatRoot ?? root;
  // GPU 资源闸复用 drawEnabled（2026-11-16 主人裁定）：qwen_draw 与 draw 共用同一台 WSL ComfyUI，
  // 让出 GPU 时两者一起关；缺省视为开，入口与提交前各复核一次（语义与 draw 一致）。
  const enabled = () => (deps.drawEnabled?.() ?? true) !== false;
  const round = scope.round;
  // 资源闸：关闭时尽早拒绝（与 draw 同一开关、同一语义——让出 GPU）。
  if (!enabled()) throw new Error(deps.prompts.messages["draw_disabled"] ?? "draw_disabled");
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (typeof args.prompt !== "string" || !prompt || prompt.length > 800) throw new Error(deps.prompts.messages["qwen_prompt"] ?? "qwen_prompt");
  if (!deps.comfyUrl) throw new Error(deps.prompts.messages["draw_off"] ?? "draw_off");
  if (args.resolution !== undefined && args.resolution !== 1024 && args.resolution !== 2048) throw new Error(deps.prompts.messages["qwen_resolution"] ?? "qwen_resolution");
  if (args.ratio !== undefined && !Object.hasOwn(RATIO_SIZES, args.ratio)) throw new Error(deps.prompts.messages["qwen_ratio"] ?? "qwen_ratio");
  if (args.fast !== undefined && typeof args.fast !== "boolean") throw new Error(deps.prompts.messages["qwen_fast"] ?? "qwen_fast");
  if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0 || args.seed > 4294967295)) throw new Error(deps.prompts.messages["qwen_seed"] ?? "qwen_seed");
  if (args.ref !== undefined && typeof args.ref !== "string") throw new Error(renderTemplate(deps.prompts.messages["qwen_ref_type"] ?? "{{ref}}", { ref: String(args.ref) }));
  if (round === undefined) throw new Error(deps.prompts.messages["draw_round_missing"] ?? "draw_round_missing");
  // pending 跨 scopeKey 互斥（会话级单飞）；守卫只看当前 scopeKey 的状态，同会话其它任务的作用域顶不掉它
  if (scopes.hasPending(scope.conversationId)) throw new Error(deps.prompts.messages["draw_inflight"] ?? "draw_inflight");
  const current = scopes.get(scope.conversationId, scope.scopeKey);
  if (current?.used) throw new Error(deps.prompts.messages["draw_used"] ?? "draw_used");
  if (current?.submitted) throw new Error(deps.prompts.messages["draw_uncertain"] ?? "draw_uncertain");
  const ref = args.ref !== undefined ? prepareRef(deps, root, chatRoot, args.ref) : undefined;
  const state: RoundState = scopes.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false }));
  state.pending = true;
  scopes.set(scope.conversationId, state);
  // 提交前二次复核：execGraph 在真正 POST 前同步调 onSubmitted，关闭则抛、不置 submitted（可重试）。
  const onSubmitted = () => {
    if (!enabled()) throw new QwenDrawDisabledError();
    state.submitted = true;
    deps.onLongWork?.("qwen_draw", round);
  };
  try {
    const bp = deps.bypassOf?.(round);
    const png = await runQwenDraw(deps.comfyUrl, {
      prompt,
      ratio: args.ratio ?? "1:1",
      resolution: args.resolution ?? 1024,
      fast: args.fast === true,
      ...(ref ? { ref: { name: "", bytes: ref.bytes, ext: ref.ext } } : {}),
      ...(args.seed !== undefined ? { seed: args.seed } : {}),
      ...(bp?.pos ? { pos: bp.pos } : {}),
      ...(bp?.neg ? { neg: bp.neg } : {}),
    }, onSubmitted, signal);
    signal?.throwIfAborted();
    const dir = join(writeRoot, "gen");
    mkdirSync(dir, { recursive: true });
    const file = `${Date.now()}-${randomUUID()}.png`;
    writeFileSync(join(dir, file), png, { flag: "wx" });
    state.used = true;
    // 机械直发（同 draw 2026-11-13 主人裁定）：出图即经 outbox 发出，不占开口额度；
    // 入队失败回退提示模型手动 say_media 补发，图不丢。
    const trigger = deps.triggerOf?.(round);
    const ts = Date.now();
    try {
      const payload: OutboundPayload = {
        items: [],
        media: `gen/${file}`,
        quote: false,
        ...(trigger?.messageId !== undefined ? { quoteId: trigger.messageId } : {}),
        ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
        at: ts,
        key: `${scope.conversationId}:qwengen:${String(round)}`,
      };
      await send(payload);
      try { deps.onOutboundEnqueued?.(scope.conversationId as ConversationId); } catch { /* 冲刷异常不影响出图结果 */ }
      return { output: [{ type: "text", text: renderTemplate(deps.prompts.messages["qwen_done"] ?? "gen/{{file}}", { file }) }] };
    } catch (sendError) {
      console.error("[fish] qwen_draw auto-send failed", sendError instanceof Error ? sendError.message : sendError);
      return { output: [{ type: "text", text: renderTemplate(deps.prompts.messages["qwen_done_fallback"] ?? "gen/{{file}}", { file }) }] };
    }
  } catch (error) {
    if (error instanceof QwenDrawDisabledError) {
      console.error("[fish] qwen_draw disabled before submit");
      throw new Error(deps.prompts.messages["draw_disabled"] ?? "draw_disabled");
    }
    if (error instanceof ComfyExecutionFailed) state.submitted = false;
    const detail = error instanceof Error ? error.message : "unknown";
    console.error(`[fish] qwen_draw failed: ${detail}`);
    throw new Error(error instanceof ComfyBusy ? (deps.prompts.messages["draw_busy"] ?? "draw_busy") : (deps.prompts.messages["qwen_failed"] ?? "qwen_failed"));
  } finally {
    state.pending = false;
    // 释放：没有守卫价值的干净状态按 (owner, scopeKey) 精确清理；submitted / used 留作本轮守卫
    if (!state.submitted && !state.used) scopes.delete(scope.conversationId, scope.scopeKey);
  }
}

export function createQwenDrawTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<QwenDrawToolArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一把 scopeKey 锁
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      return execQwenDrawKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        send: (payload) => enqueueOutbound(api, payload, context),
        signal: context?.abortSignal,
      });
    },
  });
}
