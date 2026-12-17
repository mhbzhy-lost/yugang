/**
 * 本地画图工具面（主模型入口）：主模型只传自然语言 instruction（+ 可选 ref / reset），
 * 由云端专职画图 Agent（models.drawer，cloud-drawer.ts）规划成全底模画图参数，再做 ref 安全围栏 +
 * 单飞锁内 ComfyUI 执行；出图经 outbox 机械直发。bypass 只在锁内经 buildDrawGraph 注入，不进规划输入。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { normalizeInitViaWorkerAsync, usesSips } from "../../media/image-ops.ts";
import { spawnCapture } from "../../media/spawn-capture.ts";
import { enqueueOutbound, isQuoteForced, type OutboundPayload } from "../say-shared.ts";
import { ComfyBusy, ComfyExecutionFailed, evictStaticRefImages, execGraph, runExclusive, uploadRefImage, uploadStaticRefImage, type DrawStage } from "./engine.ts";
import { validateAllDrawBackends } from "./backends/registry.ts";
import { CloudDrawerError, normalizeRefInput, planCloudDraw, type CloudDrawPlanResult, type PlanCloudDrawInput } from "./cloud-drawer.ts";
import { LocalDrawSessionStore } from "./local-llm.ts";
import { buildDrawGraph, type DrawArgs } from "./prepare.ts";

export type { DrawArgs };

/** 主模型可见的 draw 入参：自然语言 instruction + 可选参考图 + 可选全新画面标记。 */
export interface DrawToolArgs {
  instruction: string;
  ref?: string;
  reset?: boolean;
}

const MAX_INSTRUCTION_CHARS = 2000;
/** 单轮规划失败上限：超过即拒绝本轮再画（避免 drawer 反复失败时模型无休止重试）。 */
const MAX_PLAN_FAILURES_PER_ROUND = 2;

/** 单会话单状态：pending 跨 scopeKey 互斥，submitted / used / planFailures 只在同一 scopeKey（轮 / 任务）内累计。 */
type RoundState = { scopeKey: string; pending: boolean; submitted: boolean; used: boolean; planFailures: number };
const scopes = new ScopeStateTable<RoundState>();
/** 云端 drawer 的增量上下文（按 conversationId 隔离，双轨提示词字符预算提升至 12000；与 /draw 机械命令的 localDrawStore 互不相干）。 */
const drawSessions = new LocalDrawSessionStore({ maxChars: 12_000 });
const REF_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif"]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** 提交前二次复核发现画图已被热关闭：在 onSubmitted 回调里抛出，阻止真正 POST，且不置 submitted。 */
class DrawDisabledError extends Error {}

export interface DrawKernelInput {
  args: DrawToolArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 出站入队（主鱼 = enqueueOutbound(api, payload, context)；子代理收集后走自己的出口，不得直发）。 */
  send: (payload: OutboundPayload) => Promise<void>;
  signal?: AbortSignal;
}

/**
 * 本地画图纯内核：入口总闸、参数校验、draw_uncertain 禁重 POST 锁、云端规划、ref 围栏、单飞锁内 ComfyUI 执行、
 * 出图与入队，全靠显式 scopeKey（主鱼 roundScopeKey(round)、子代理 jobId），不读 LiveDoc。
 */
export async function execLocalDrawKernel({ args, scope, deps, send, signal }: DrawKernelInput): Promise<KernelTextOutput> {
  const root = resolve(deps.mediaRoot);
  const realRoot = (() => { try { return realpathSync(root); } catch { return root; } })();
  // 画图总开关（fish.config.json 的 drawEnabled，热加载，资源闸）：缺省视为开；每次现读，
  // 入口与提交前各复核一次，关闭期间让出 GPU。
  const enabled = () => (deps.drawEnabled?.() ?? true) !== false;
  const round = scope.round;
  // 1. 入口总闸与基础参数校验
  if (!enabled()) throw new Error(deps.prompts.messages["draw_disabled"] ?? "draw_disabled");
      const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
      if (!instruction || instruction.length > MAX_INSTRUCTION_CHARS) throw new Error(deps.prompts.messages["draw_instruction"] ?? "draw_instruction");
      if (!deps.comfyUrl) throw new Error(deps.prompts.messages["draw_off"] ?? "draw_off");
      // 主模型显式传了 ref：非字符串 / 空白归一后为空一律拒绝，绝不静默退化成从零画图
      let explicitRef: string | undefined;
      if (args.ref !== undefined) {
        if (typeof args.ref !== "string") throw new Error(deps.prompts.messages["draw_ref_type"] ?? "draw_ref_type");
        explicitRef = normalizeRefInput(args.ref);
        if (explicitRef === undefined) throw new Error(renderTemplate(deps.prompts.messages["draw_ref_outside"] ?? "{{ref}}", { ref: String(args.ref) }));
      }

  // 2. 轮 / 任务状态检查（submitted / used / planFailures 只在同一 scopeKey 内累计；pending 跨 scopeKey 会话级单飞）
  if (round === undefined) throw new Error(deps.prompts.messages["draw_round_missing"] ?? "draw_round_missing");
  // pending 跨 scopeKey 互斥（会话级单飞）：任一作用域在途即拒，两个画图绝不并发跑
  if (scopes.hasPending(scope.conversationId)) throw new Error(deps.prompts.messages["draw_inflight"] ?? "draw_inflight");
  // 守卫只读当前 scopeKey 的状态：同会话异步任务的 jobId 作用域顶不掉主鱼轮的 draw_uncertain / draw_used
  const state: RoundState = scopes.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false, planFailures: 0 }));
  if (state.used) throw new Error(deps.prompts.messages["draw_used"] ?? "draw_used");
  if (state.submitted) throw new Error(deps.prompts.messages["draw_uncertain"] ?? "draw_uncertain");
  if (state.planFailures >= MAX_PLAN_FAILURES_PER_ROUND) throw new Error(deps.prompts.messages["draw_plan_limit"] ?? "draw_plan_limit");
  // 规划前即置 pending（最外层 finally 复位）：防止同条消息并行重入；两段 prepareRef 都在持锁期内，中间无互斥空窗
  state.pending = true;
  scopes.set(scope.conversationId, state);

  // 画图规划模型按会话现解析（models.byGroup）：回调给了就盖过静态 drawerModel，未覆盖的会话仍用静态值
  const convId = String(scope.conversationId);
  const drawerModel = deps.drawerModelOf?.(convId) ?? deps.drawerModel;
  const drawerFallbacks = deps.drawerFallbacksOf ? deps.drawerFallbacksOf(convId) : deps.drawerFallbacks;
  let plan: CloudDrawPlanResult;
  let refBuffer: { png: Buffer } | undefined;
  // pending 从规划前一直持有到出图 / 入队收尾：最外层 finally 统一复位（含两段 prepareRef 与单飞锁内执行）
  try {
    try {
      // 3. 主模型显式传的参考图先过 prepareRef 围栏：越界/缺失不白消耗云端规划；预读的缓冲在单飞锁内直接复用
      if (explicitRef !== undefined) refBuffer = await prepareRef(deps, root, realRoot, explicitRef, signal);
      // 4. 云端专职画图规划（bypass 绝不进入规划输入）
      if (deps.drawPlan) {
        plan = await deps.drawPlan({
          sessionKey: scope.conversationId,
          instruction,
          ...(explicitRef !== undefined ? { explicitRef } : {}),
          ...(args.reset !== undefined ? { reset: args.reset } : {}),
          models: deps.models!,
          modelRef: drawerModel!,
          ...(drawerFallbacks !== undefined ? { fallbackModelRefs: drawerFallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          prompts: deps.prompts,
          ...(deps.drawBackend ? { drawBackend: deps.drawBackend } : {}),
          ...(deps.drawMainBackend ? { drawMainBackend: deps.drawMainBackend } : {}),
          ...(deps.drawBackends ? { drawBackends: deps.drawBackends } : {}),
          ...(deps.drawCardsRoot !== undefined ? { drawCardsRoot: deps.drawCardsRoot } : {}),
          store: drawSessions,
          signal,
        } as PlanCloudDrawInput);
      } else {
        if (!deps.models || !drawerModel) throw new CloudDrawerError("model_missing", "drawer not configured");
        plan = await planCloudDraw({
          sessionKey: scope.conversationId,
          instruction,
          ...(explicitRef !== undefined ? { explicitRef } : {}),
          ...(args.reset !== undefined ? { reset: args.reset } : {}),
          models: deps.models,
          modelRef: drawerModel,
          ...(drawerFallbacks !== undefined ? { fallbackModelRefs: drawerFallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          prompts: deps.prompts,
          ...(deps.drawBackend ? { drawBackend: deps.drawBackend } : {}),
          ...(deps.drawMainBackend ? { drawMainBackend: deps.drawMainBackend } : {}),
          ...(deps.drawBackends ? { drawBackends: deps.drawBackends } : {}),
          ...(deps.drawCardsRoot !== undefined ? { drawCardsRoot: deps.drawCardsRoot } : {}),
          store: drawSessions,
          signal,
        });
      }
    } catch (error) {
      if (error instanceof CloudDrawerError) {
        // 规划失败：递增本轮计数并抛固定文案（不透上游原文、不置 submitted/used）
        state.planFailures += 1;
        console.error(`[fish] draw plan failed (${error.code}): ${error.message}`.slice(0, 300));
        throw new Error(deps.prompts.messages["draw_plan_failed"] ?? "draw_plan_failed");
      }
      throw error;
    }
    const resolved = plan.resolved;

    // 5. 无 explicitRef 但 drawer 选了历史 genRef：规划后再过 prepareRef 围栏；已有预读缓冲则直接复用
    const ref = resolved.mode === "ref" && plan.args.ref !== undefined
      ? (refBuffer ?? await prepareRef(deps, root, realRoot, plan.args.ref, signal))
      : undefined;
    const uploadRef = deps.drawUploadRef ?? uploadRefImage;
    const uploadStaticRef = deps.drawUploadStaticRef ?? uploadStaticRefImage;
    const exec = deps.drawExec ?? execGraph;
    let uploadedCardRefNames: string[] = [];
    try {
      const stageCb = deps.onDrawStage && round !== undefined ? (stage: DrawStage) => deps.onDrawStage?.(round, stage) : undefined;
      const bp = deps.bypassOf?.(round);
      const png = await runExclusive(async () => {
        const refInputName = ref ? await uploadRef(deps.comfyUrl!, ref.png, "png", signal) : undefined;
        uploadedCardRefNames = [];
        if (plan.cardBundle) {
          for (const asset of plan.cardBundle.characterAssets) {
            const name = `yugang-card-${asset.id}-${asset.sha256.slice(0, 12)}.${asset.ext}`;
            uploadedCardRefNames.push(await uploadStaticRef(deps.comfyUrl!, asset.bytes, name, signal));
          }
          for (const asset of plan.cardBundle.styleAssets) {
            const name = `yugang-style-${asset.id}-${asset.sha256.slice(0, 12)}.${asset.ext}`;
            uploadedCardRefNames.push(await uploadStaticRef(deps.comfyUrl!, asset.bytes, name, signal));
          }
        }
        const built = buildDrawGraph(resolved, {
          ...(refInputName ? { refInputName } : {}),
          ...(uploadedCardRefNames.length ? {
            cardRefNames: uploadedCardRefNames,
            cardLoras: plan.cardBundle!.cardLoras,
            cardPromptTags: plan.cardBundle!.cardV8Tags,
          } : {}),
          ...(bp?.pos ? { pos: bp.pos } : {}),
          ...(bp?.neg ? { neg: bp.neg } : {}),
        });
        // 提交前二次复核：execGraph 在真正 POST 前同步调 onSubmitted（其间无 await），
        // 关闭则抛 DrawDisabledError 阻止 POST，且 submitted 保持 false（可重试）；正常放行再同步发 onLongWork。
        const onSubmitted = () => {
          if (!enabled()) throw new DrawDisabledError();
          state.submitted = true;
          deps.onLongWork?.(built.workingVariant, round);
        };
        const hasStageTracking = Boolean(
          stageCb && (built.stageNodes?.length || (built.stageMap && Object.keys(built.stageMap).length > 0)),
        );
        return await exec(deps.comfyUrl!, built.graph, {
          deadline: built.deadline,
          outputNode: built.outputNode,
          outputType: built.outputType,
          onSubmitted,
          ...(hasStageTracking ? {
            onStage: stageCb,
            ...(built.stageNodes?.length ? { stageNodes: built.stageNodes } : {}),
            ...(built.stageMap ? { stageMap: built.stageMap } : {}),
          } : {}),
          ...(resolved.backend.extraModelFileFields ? { extraModelFileFields: resolved.backend.extraModelFileFields } : {}),
          signal,
        });
      });
      // 出图后、落盘/入队前的取消闸：超时晚到的图不再写 gen/ 也不再入 outbox；
      // submitted 保持 true（作业已被接受），本轮重试吃 draw_uncertain，不重 POST。
      signal?.throwIfAborted();
      const dir = join(root, "gen");
      mkdirSync(dir, { recursive: true });
      const file = `${Date.now()}-${randomUUID()}.png`;
      writeFileSync(join(dir, file), png, { flag: "wx" });
      state.used = true;
      // 增量历史：reset 在出图成功后才清旧写新（规划失败不动历史）；genRef 供下一轮改图引用
      const genRef = `gen/${file}`;
      if (args.reset === true) drawSessions.reset(scope.conversationId);
      const snap = drawSessions.snapshot(scope.conversationId);
      drawSessions.append(scope.conversationId, { user: instruction, argsJson: plan.argsJson, at: Date.now(), genRef }, args.reset === true ? snap.generation : plan.generation);
      // 机械发图（主人裁定 2026-11-13）：出图即经 outbox 直发，不再让模型调 say_media。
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
          key: `${scope.conversationId}:drawimg:${String(round)}`,
        };
        await send(payload);
        // 入队即冲：不等模型下一轮 / onFlush，图立刻经 fish.drain 发出（宿主回调自行 catch）
        try { deps.onOutboundEnqueued?.(scope.conversationId as ConversationId); } catch { /* 冲刷异常不影响出图结果 */ }
        return { output: [{ type: "text", text: renderTemplate(deps.prompts.messages["draw_done"] ?? "gen/{{file}}", { file }) }] };
      } catch (sendError) {
        console.error("[fish] draw auto-send failed", sendError instanceof Error ? sendError.message : sendError);
        return { output: [{ type: "text", text: renderTemplate(deps.prompts.messages["draw_done_fallback"] ?? "gen/{{file}}", { file }) }] };
      }
    } catch (error) {
      if (error instanceof DrawDisabledError) {
        console.error("[fish] draw disabled before submit");
        throw new Error(deps.prompts.messages["draw_disabled"] ?? "draw_disabled");
      }
      if (error instanceof ComfyExecutionFailed && (!resolved.backend.noRetryOnExecError || error.rejectedBeforeRun)) {
        state.submitted = false;
        if (error.rejectedBeforeRun && uploadedCardRefNames.length > 0) {
          evictStaticRefImages(deps.comfyUrl!, uploadedCardRefNames);
        }
      }
      const detail = error instanceof Error ? error.message : "unknown";
      console.error(`[fish] draw failed: ${detail}`);
      throw new Error(error instanceof ComfyBusy ? (deps.prompts.messages["draw_busy"] ?? "draw_busy") : (deps.prompts.messages["draw_failed"] ?? "draw_failed"));
    }
  } finally {
    state.pending = false;
    // 释放：没有守卫价值的干净状态按 (owner, scopeKey) 精确清理；submitted / used / planFailures 留作本轮守卫
    if (!state.submitted && !state.used && state.planFailures === 0) scopes.delete(scope.conversationId, scope.scopeKey);
  }
}

/** 参考图围栏：路径安全校验 + 缩到受限像素预算并转 PNG（与 prepare.ts 的围栏口径一致，越界 / 缺失 / 损坏一律拒）。 */
async function prepareRef(deps: ToolPackageDeps, root: string, realRoot: string, raw: string, signal?: AbortSignal): Promise<{ png: Buffer }> {
  const ref = raw.trim().replace(/^\[|\]$/g, "");
  const full = resolve(root, ref);
  const rel = relative(root, full).split(sep).join("/");
  const err = (message: string | undefined) => new Error(renderTemplate(message ?? "{{ref}}", { ref }));
  if (!full.startsWith(root + sep) || !["inbound/", "gen/"].some((prefix) => rel.startsWith(prefix))) throw err(deps.prompts.messages["draw_ref_outside"]);
  let real: string;
  try { real = realpathSync(full); } catch { throw err(deps.prompts.messages["draw_ref_missing"]); }
  if (!real.startsWith(realRoot + sep)) throw err(deps.prompts.messages["draw_ref_outside"]);
  let st;
  try { st = statSync(real); } catch { throw err(deps.prompts.messages["draw_ref_missing"]); }
  if (!st.isFile()) throw err(deps.prompts.messages["draw_ref_missing"]);
  if (!REF_EXTS.has(extname(full).toLowerCase())) throw err(deps.prompts.messages["draw_ref_type"]);
  if (st.size > 20 * 1024 * 1024) throw err(deps.prompts.messages["draw_ref_big"]);
  const png = await normalizeInitImage(real, signal);
  if (!png) throw err(deps.prompts.messages["draw_ref_broken"]);
  return { png };
}

export function createDrawTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  validateAllDrawBackends();
  if (deps.drawBackends) validateAllDrawBackends(deps.drawBackends);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DrawToolArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一把 scopeKey 锁
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      return execLocalDrawKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        send: (payload) => enqueueOutbound(api, payload, context),
        signal: context?.abortSignal,
      });
    },
  });
}

/** 与旧通道相同：图片缩到受限像素预算，转换为 PNG。
 *  macOS 走 sips（参数逐字保留，改异步 spawn 以消费取消信号，不再阻塞 watchdog），
 *  其它平台走 sharp worker（同步契约，自带底层 timeout）；否则容器内 ref 改图不可用。 */
async function normalizeInitImage(full: string, signal?: AbortSignal): Promise<Buffer | null> {
  if (!usesSips()) return normalizeInitViaWorkerAsync(full, signal);
  try {
    const probe = await spawnCapture("sips", ["-g", "pixelWidth", "-g", "pixelHeight", full], { timeoutMs: 20_000, signal });
    const out = probe.status === 0 ? probe.stdout.toString() : "";
    const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
    const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null;
    const scale = Math.min(1, 1216 / Math.max(w, h), Math.sqrt((832 * 1216) / (w * h)));
    const side = (n: number) => Math.max(64, Math.floor(n / 16) * 16);
    const tmp = join(tmpdir(), `draw-init-${randomUUID()}.png`);
    let buf: Buffer;
    try {
      const conv = await spawnCapture("sips", ["-s", "format", "png", "-z", String(side(h * scale)), String(side(w * scale)), full, "--out", tmp], { timeoutMs: 30_000, signal });
      if (conv.status !== 0) return null;
      buf = readFileSync(tmp);
    } finally { rmSync(tmp, { force: true }); }
    return buf.length >= 24 && buf.subarray(0, 8).equals(PNG) ? buf : null;
  } catch { return null; }
}
