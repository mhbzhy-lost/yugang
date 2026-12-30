/**
 * 本地画图工具面（画师子代理内核）：画师（agents/draw）自己写出 11 键双轨画图参数（`layout_prompt` / `prompt` / `description` / `ratio` /
 * `ref` / `hd` / `fast` / `characters` / `character` / `clothes` / `shoes`）+ 可选 `reset`，本内核用 `prepareCloudDrawArgs`
 * 做零 LLM 的确定性校验（ref 白名单硬绑定、双轨必填、纯英文闸、角色卡互斥与自纠提示），再做 ref 安全围栏 +
 * 单飞锁内 ComfyUI 执行；出图经 outbox 机械直发。bypass 只在锁内经 buildDrawGraph 注入，不进校验输入。
 * 参数校验失败原样作为工具错误返回画师自纠，每 scope 最多 3 次（复用 draw_plan_limit 文案）。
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
import { getDrawBackend, validateAllDrawBackends } from "./backends/registry.ts";
import { loadAvailableCharacterCards } from "./character-cards.ts";
import { MAIN_DRAW_BACKEND_ID, normalizeRefInput, prepareCloudDrawArgs, sessionGenRefsOf } from "./cloud-args.ts";
import { LocalDrawSessionStore, type LocalDrawSnapshot } from "./local-llm.ts";
import { buildDrawGraph, type DrawArgs } from "./prepare.ts";

export type { DrawArgs };

/**
 * 画师 `draw` 的入参：11 键双轨画图参数 + 可选 `reset`。绝不暴露 `model` / `style`（底模由热配置 drawMainBackend 决定）。
 * `characters` 为角色卡 key 列表（映射到 DrawArgs.cardCharacters，与 RS 双人 DrawArgs.characters 严格分开）；
 * `description` 为可选的英文自然语言画面描述区（双槽第二槽，由 buildDrawGraph 按底模机械拼接到 `prompt`，纯 tag 底模禁传）。
 */
export interface DrawToolArgs {
  layout_prompt?: string;
  prompt: string;
  description?: string;
  ratio?: string;
  ref?: string;
  hd?: boolean;
  fast?: boolean;
  nsfw?: boolean;
  characters?: string[];
  character?: string;
  clothes?: boolean;
  shoes?: boolean;
  reset?: boolean;
}

/** 单 scope 参数校验失败上限：超过即拒绝本轮再画（画师反复写错参数时模型无休止重试）。 */
export const MAX_ARG_FAILURES_PER_ROUND = 3;
/** 历史上下文里用户要求回落文本的截断长度（没有 userSummary 时取 layout_prompt / prompt 开头）。 */
const USER_SUMMARY_FALLBACK_CHARS = 200;

/** 单会话单状态：pending 跨 scopeKey 互斥，submitted / used / argFailures 只在同一 scopeKey（轮 / 任务）内累计。 */
type RoundState = { scopeKey: string; pending: boolean; submitted: boolean; used: boolean; argFailures: number };
const scopes = new ScopeStateTable<RoundState>();
/** 画师的增量上下文（按 conversationId 隔离，双轨提示词字符预算 12000；与 /draw 机械命令的 localDrawStore 互不相干）。 */
const drawSessions = new LocalDrawSessionStore({ maxChars: 12_000 });
const REF_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif"]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** 提交前二次复核发现画图已被热关闭：在 onSubmitted 回调里抛出，阻止真正 POST，且不置 submitted。 */
class DrawDisabledError extends Error {}

/** 画师任务帧用的历史快照（只读；`buildDrawHistoryBlock(snapshot.turns)` 拼入 user 消息）。 */
export function snapshotDrawSession(conversationId: string): LocalDrawSnapshot {
  return drawSessions.snapshot(conversationId);
}

/** 机械核验某 (conversationId, scopeId) 是否已提交过 ComfyUI POST 但尚未正常收口（禁止同回合二次 POST）。 */
export function isDrawScopeUncertain(conversationId: string, scopeId: string): boolean {
  const state = scopes.get(conversationId, scopeId);
  return state !== undefined && state.submitted === true && state.used !== true;
}

/** 单测用：清空指定会话的画师增量历史。 */
export function resetDrawSessionForTest(conversationId: string): void {
  drawSessions.reset(conversationId);
}

/** 当前主鱼 `draw` 底模（热配置 drawMainBackend；缺省 anima3.8b-wan）。 */
export function activeMainDrawBackendId(deps: Pick<ToolPackageDeps, "drawMainBackend">): string {
  return deps.drawMainBackend?.() ?? MAIN_DRAW_BACKEND_ID;
}

/** 角色卡目录：底模支持角色卡时加载（drawCardsRoot 可覆盖资产根）；不支持时为 undefined。 */
function loadCardCatalogForDraw(deps: ToolPackageDeps, backendId: string): ReturnType<typeof loadAvailableCharacterCards> | undefined {
  const backend = getDrawBackend(backendId, deps.drawBackends);
  if (!backend || backend.capabilities.characterCards !== true) return undefined;
  return loadAvailableCharacterCards(deps.drawCardsRoot);
}

export interface DrawKernelInput {
  args: DrawToolArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 出站入队（主鱼 = enqueueOutbound(api, payload, context)；子代理收集后走自己的出口，不得直发）。 */
  send: (payload: OutboundPayload) => Promise<void>;
  signal?: AbortSignal;
  /** 宿主核验过的参考图白名单（派单 refs）；`ref` 只能落在这或本会话历史出图内。缺省只放行历史出图。 */
  allowedExplicitRefs?: readonly string[];
  /** 写入增量历史的用户要求摘要；缺省回落 layout_prompt / prompt 开头 200 字。 */
  userSummary?: string;
  /** 一次性无历史模式（群聊画师子代理）：不读 drawSessions（sessionGenRefs 传空），出图成功后也不写 / 不改 drawSessions。缺省 false。 */
  readonly stateless?: boolean;
}

/**
 * 本地画图纯内核：入口总闸、确定性参数校验（零 LLM）、draw_uncertain 禁重 POST 锁、ref 围栏、单飞锁内 ComfyUI 执行、
 * 出图与入队，全靠显式 scopeKey（主鱼 roundScopeKey(round)、子代理 jobId），不读 LiveDoc。
 */
export async function execLocalDrawKernel({ args, scope, deps, send, signal, allowedExplicitRefs, userSummary, stateless = false }: DrawKernelInput): Promise<KernelTextOutput> {
  const root = resolve(deps.mediaRoot);
  const realRoot = (() => { try { return realpathSync(root); } catch { return root; } })();
  // 画图总开关（fish.config.json 的 drawEnabled，热加载，资源闸）：缺省视为开；每次现读，
  // 入口与提交前各复核一次，关闭期间让出 GPU。
  const enabled = () => (deps.drawEnabled?.() ?? true) !== false;
  const round = scope.round;
  // 1. 入口总闸与基础参数校验
  if (!enabled()) throw new Error(deps.prompts.messages["draw_disabled"] ?? "draw_disabled");
  if (typeof args?.prompt !== "string" || !args.prompt.trim()) throw new Error(deps.prompts.messages["draw_prompt"] ?? "draw_prompt");
  if (!deps.comfyUrl) throw new Error(deps.prompts.messages["draw_off"] ?? "draw_off");

  // 2. 轮 / 任务状态检查（submitted / used / argFailures 只在同一 scopeKey 内累计；pending 跨 scopeKey 会话级单飞）
  if (round === undefined) throw new Error(deps.prompts.messages["draw_round_missing"] ?? "draw_round_missing");
  // pending 跨 scopeKey 互斥（会话级单飞）：任一作用域在途即拒，两个画图绝不并发跑
  if (scopes.hasPending(scope.conversationId)) throw new Error(deps.prompts.messages["draw_inflight"] ?? "draw_inflight");
  // 守卫只读当前 scopeKey 的状态：同会话异步任务的 jobId 作用域顶不掉主鱼轮的 draw_uncertain / draw_used
  const state: RoundState = scopes.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false, argFailures: 0 }));
  if (state.used) throw new Error(deps.prompts.messages["draw_used"] ?? "draw_used");
  if (state.submitted) throw new Error(deps.prompts.messages["draw_uncertain"] ?? "draw_uncertain");
  if (state.argFailures >= MAX_ARG_FAILURES_PER_ROUND) throw new Error(deps.prompts.messages["draw_plan_limit"] ?? "draw_plan_limit");
  // 校验前即置 pending（最外层 finally 复位）：防止同条消息并行重入
  state.pending = true;
  scopes.set(scope.conversationId, state);

  const backendId = activeMainDrawBackendId(deps);
  let prepared: ReturnType<typeof prepareCloudDrawArgs>;
  // 校验前记下历史 generation：出图后按它写回（规划期间被别的任务改过历史就不写，fail-closed）
  let generation: number;
  // pending 从校验前一直持有到出图 / 入队收尾：最外层 finally 统一复位（含 prepareRef 与单飞锁内执行）
  try {
    try {
      // 3. 确定性参数校验（零 LLM）：ref 白名单硬绑定、双轨必填、纯英文闸、角色卡互斥与自纠提示
      const session = stateless ? undefined : drawSessions.snapshot(scope.conversationId);
      generation = session?.generation ?? 0;
      prepared = prepareCloudDrawArgs({
        args: pickDrawToolArgs(args),
        messages: deps.prompts.messages,
        backendId,
        ...(deps.drawBackends ? { drawBackends: deps.drawBackends } : {}),
        ...(allowedExplicitRefs ? { allowedExplicitRefs } : {}),
        sessionGenRefs: session ? sessionGenRefsOf(session) : [],
        ...(args.ref === undefined ? { cardCatalog: loadCardCatalogForDraw(deps, backendId) } : {}),
      });
    } catch (error) {
      // 参数校验失败：递增本轮计数并把具体原因原样返回画师自纠（不置 submitted / used）
      state.argFailures += 1;
      console.error(`[fish] draw args rejected: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      throw error;
    }
    const resolved = prepared.resolved;

    // 4. 参考图过 prepareRef 围栏（校验已确认在白名单内；越界 / 缺失 / 损坏一律拒），预读的缓冲在单飞锁内直接复用
    const ref = resolved.mode === "ref" && prepared.args.ref !== undefined
      ? await prepareRef(deps, root, realRoot, prepared.args.ref, signal)
      : undefined;    const uploadRef = deps.drawUploadRef ?? uploadRefImage;
    const uploadStaticRef = deps.drawUploadStaticRef ?? uploadStaticRefImage;
    const exec = deps.drawExec ?? execGraph;
    let uploadedCardRefNames: string[] = [];
    try {
      const stageCb = deps.onDrawStage && round !== undefined ? (stage: DrawStage) => deps.onDrawStage?.(round, stage) : undefined;
      const bp = deps.bypassOf?.(round);
      const png = await runExclusive(async () => {
        const refInputName = ref ? await uploadRef(deps.comfyUrl!, ref.png, "png", signal) : undefined;
        uploadedCardRefNames = [];
        if (prepared.cardBundle) {
          for (const asset of prepared.cardBundle.characterAssets) {
            const name = `yugang-card-${asset.id}-${asset.sha256.slice(0, 12)}.${asset.ext}`;
            uploadedCardRefNames.push(await uploadStaticRef(deps.comfyUrl!, asset.bytes, name, signal));
          }
          for (const asset of prepared.cardBundle.styleAssets) {
            const name = `yugang-style-${asset.id}-${asset.sha256.slice(0, 12)}.${asset.ext}`;
            uploadedCardRefNames.push(await uploadStaticRef(deps.comfyUrl!, asset.bytes, name, signal));
          }
        }
        const built = buildDrawGraph(resolved, {
          ...(refInputName ? { refInputName } : {}),
          ...(uploadedCardRefNames.length ? {
            cardRefNames: uploadedCardRefNames,
            cardLoras: prepared.cardBundle!.cardLoras,
            cardPromptTags: prepared.cardBundle!.cardV8Tags,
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
      // 增量历史：reset 在出图成功后才清旧写新（参数校验失败不动历史）；genRef 供下一轮改图引用
      // stateless（群聊画师子代理）：一次性无历史，既不读也不写 drawSessions
      const genRef = `gen/${file}`;
      if (!stateless) {
        if (args.reset === true) drawSessions.reset(scope.conversationId);
        const snap = drawSessions.snapshot(scope.conversationId);
        const user = userSummary ?? fallbackUserSummary(args);
        drawSessions.append(scope.conversationId, { user, argsJson: prepared.argsJson, at: Date.now(), genRef }, args.reset === true ? snap.generation : generation);
      }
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
    // 释放：没有守卫价值的干净状态按 (owner, scopeKey) 精确清理；submitted / used / argFailures 留作本轮守卫
    if (!state.submitted && !state.used && state.argFailures === 0) scopes.delete(scope.conversationId, scope.scopeKey);
  }
}

/** 画师入参 → 11 键白名单挑拣前的预处理：`reset` 不进画图参数（其余由 prepareCloudDrawArgs 内的 pickCloudDrawArgs 挑拣）。 */
function pickDrawToolArgs(args: DrawToolArgs): Record<string, unknown> {
  const { reset: _reset, ...rest } = args;
  return rest;
}

/** 没给 userSummary 时，历史里的用户要求回落为 layout_prompt / prompt 开头 200 字。 */
function fallbackUserSummary(args: DrawToolArgs): string {
  const source = typeof args.layout_prompt === "string" && args.layout_prompt.trim() ? args.layout_prompt : args.prompt;
  return source.trim().slice(0, USER_SUMMARY_FALLBACK_CHARS);
}

/** 参考图围栏：路径安全校验 + 缩到受限像素预算并转 PNG（与 prepare.ts 的围栏口径一致，越界 / 缺失 / 损坏一律拒）。 */
async function prepareRef(deps: ToolPackageDeps, root: string, realRoot: string, raw: string, signal?: AbortSignal): Promise<{ png: Buffer }> {
  const ref = normalizeRefInput(raw) ?? "";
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
