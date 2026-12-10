/**
 * /draw 与 /draw-direct 机械命令解析与执行器（出图直接返回 media）：
 * - /draw：主人与 DRAW_GROUPS 白名单群可用，本地轻量 LLM 把中文描述规划为 Anima 参数，带分会话增量上下文；
 * - /draw-direct：仅主人，prompt 由主人直给，本地 LLM 只按前置参数挑 LoRA / 比例 / 底模 / 档位（无状态）。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptSet } from "../prompt/index.ts";
import { isMasterUserOn, type MasterMap, type PlatformId } from "../channel/address.ts";
import { ComfyBusy, comfyUrl as normalizeComfyUrl, execGraph, runExclusive, type DrawStage } from "../tools/draw/engine.ts";
import type { DrawBackend, DrawWorkingVariant } from "../tools/draw/backends/types.ts";
import {
  LocalDrawLlmError,
  LocalDrawSessionStore,
  localDrawLlmUrl as normalizeLlmUrl,
  planLocalDraw,
  planLocalDrawDirect,
  type LocalDrawPlanResult,
} from "../tools/draw/local-llm.ts";
import { buildDrawGraph, type ResolvedDrawRequest } from "../tools/draw/prepare.ts";

export type DrawCommand =
  | { kind: "usage" }
  | { kind: "reset" }
  | { kind: "draw"; text: string };

export interface RecentScrubEntry {
  readonly messageId?: string | number;
  readonly arrivalSeq?: number;
}

/** 从 recent 与 recentBySender 两张内存流水表中剔除命中 /draw 的原消息，杜绝泄入云端背景。 */
export function scrubRecentMessageFromMaps<T extends RecentScrubEntry>(
  recentMap: Map<string, T[]>,
  recentBySenderMap: Map<string, T[]>,
  chatKey: string,
  senderKey: string,
  messageId?: string | number,
  arrivalSeq?: number,
): void {
  const matches = (item: T): boolean =>
    (messageId !== undefined && item.messageId === messageId) ||
    (messageId === undefined && arrivalSeq !== undefined && item.arrivalSeq === arrivalSeq);
  const bucket = recentMap.get(chatKey);
  if (bucket) {
    const filtered = bucket.filter((item) => !matches(item));
    if (filtered.length !== bucket.length) recentMap.set(chatKey, filtered);
  }
  const sLines = recentBySenderMap.get(senderKey);
  if (sLines) {
    const filtered = sLines.filter((item) => !matches(item));
    if (filtered.length !== sLines.length) recentBySenderMap.set(senderKey, filtered);
  }
}

const RESET_TOKENS = new Set(["reset", "重置", "新图", "清空"]);

/** /draw 机械命令的身份闸：会话所在平台的主人（master 兼容旧单字符串，视作 QQ 主人）或 DRAW_GROUPS 白名单内的群成员才有权。
 *  主人按 platform 严格比对（微信主人在 QQ 群 / QQ 私聊发 /draw 不放行，反之亦然）；平台不可判定时只在恰好
 *  配了一个平台的主人时按它比对，配了多个或一个都没配一律 false（fail closed，不猜平台）。 */
export function drawCommandAllowed(
  userId: unknown,
  groupId: unknown,
  master: string | MasterMap,
  groups: readonly string[],
  platform: PlatformId | undefined,
): boolean {
  const id = String(userId ?? "");
  if (id && isMasterUserOn(master, platform, id)) return true;
  const gid = String(groupId ?? "");
  return Boolean(gid) && groups.includes(gid);
}

/**
 * 解析 /draw 机械命令：
 * - 大小写不敏感（/draw / /DRAW），支持全角空格与多行正文；
 * - 不误拦截 /drawing 等前缀相似词；
 * - 仅当命令体恰好为 reset/重置/新图/清空（无后续正文）时判为 reset。
 */
export function parseDrawCommand(raw: string): DrawCommand | null {
  const match = /^\/draw(?=$|[\s\u3000])([\s\S]*)$/i.exec(raw);
  if (!match) return null;
  const body = match[1].replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
  if (!body) return { kind: "usage" };
  if (RESET_TOKENS.has(body.toLowerCase())) return { kind: "reset" };
  return { kind: "draw", text: body };
}

export type DrawDirectCommand =
  | { kind: "usage" }
  | { kind: "draw-direct"; header: string; pos: string; neg?: string };

const DRAW_DIRECT_MARKER_RE = /(^|[\s\u3000])(pos|neg)\s*[:：]/gi;

/**
 * 解析 /draw-direct 机械命令（仅主人）：
 * - 大小写不敏感，命令名后须为空白或结束（不误匹配 /draw-directx，也不与 /draw 冲突）；
 * - 格式：`/draw-direct [前置参数] pos: <正向> [neg: <负向>]`，`pos:` / `neg:` 支持中英文冒号、任意先后顺序、多行；
 * - 标记前必须是行首或空白边界，避免误切英文单词内的 `compose:`；
 * - 空命令体或 `pos:` 缺失 / 为空 → usage。
 */
export function parseDrawDirectCommand(raw: string): DrawDirectCommand | null {
  const match = /^\/draw-direct(?=$|[\s\u3000])([\s\S]*)$/i.exec(raw);
  if (!match) return null;
  const body = match[1];
  const markers: Array<{ key: "pos" | "neg"; start: number; valueStart: number }> = [];
  for (const m of body.matchAll(DRAW_DIRECT_MARKER_RE)) {
    markers.push({
      key: m[2].toLowerCase() as "pos" | "neg",
      start: m.index + m[1].length,
      valueStart: m.index + m[0].length,
    });
  }
  if (markers.length === 0) return { kind: "usage" };
  const header = body.slice(0, markers[0].start).replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
  const values: Record<"pos" | "neg", string> = { pos: "", neg: "" };
  for (const [i, marker] of markers.entries()) {
    const end = i + 1 < markers.length ? markers[i + 1].start : body.length;
    const value = body.slice(marker.valueStart, end).replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
    // 同一标记重复出现时以首次为准，后续同名标记并入其值尾部，不静默丢弃主人原文
    values[marker.key] = values[marker.key] ? `${values[marker.key]}\n${value}` : value;
  }
  if (!values.pos) return { kind: "usage" };
  const neg = values.neg.trim();
  return {
    kind: "draw-direct",
    header,
    pos: values.pos,
    ...(neg ? { neg } : {}),
  };
}

export interface LocalDrawCommandDeps {
  mediaRoot: string;
  prompts: Pick<PromptSet, "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "messages"> &
    Partial<Pick<PromptSet, "drawLlmTagsToolSchema">>;
  tagsCsv?: string;
  store: LocalDrawSessionStore;
  inFlightChats?: Set<string>;
  drawEnabled: () => boolean;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  comfyUrl: string | undefined;
  localDrawLlmUrl: string | undefined;
  fetchImpl?: typeof fetch;
  drawExec?: typeof execGraph;
  /** 提交 ComfyUI 成功后触发起笔回执（对应 working_draw / working_draw_fast / working_draw_interaction）。 */
  onWorking?: (variant: DrawWorkingVariant) => void;
  /** ComfyUI WS 阶段进度回调（sketch / refine / detail）。 */
  onStage?: (stage: DrawStage) => void;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

export interface LocalDrawCommandResult {
  readonly text?: string;
  readonly media?: string;
}

const defaultInFlightChats = new Set<string>();

class DrawDisabledBeforeSubmitError extends Error {}
class LocalDrawUnconfiguredError extends Error {}

export interface LocalDrawBypass {
  readonly bypass?: string;
  readonly pbypass?: string;
  readonly nbypass?: string;
}

/** 出图管线不依赖 /draw 的增量上下文 store，/draw-direct 复用时省略并收窄到直通提示词字段。 */
export type LocalDrawDirectCommandDeps = Omit<LocalDrawCommandDeps, "store" | "prompts"> & {
  prompts: Pick<PromptSet, "drawDirectLlm" | "drawLlmRetry" | "drawDirectToolSchema" | "messages">;
};

export interface LocalDrawPipelineContext {
  chatKey: string;
  /** 端点校验与在途检查通过后才调用（保持与 /draw 相同的锁内规划时序）。 */
  plan: () => Promise<{ resolved: ResolvedDrawRequest }>;
  bypass?: LocalDrawBypass | null;
  /** 出图落盘成功后的钩子（/draw 用它回写增量上下文；/draw-direct 无状态不传）。 */
  onSuccess?: () => void;
  logLabel: string;
}

/** /draw 与 /draw-direct 共用的出图管线：端点校验 → 群级单飞 → 规划 → runExclusive → 落盘 → 分类回执。 */
async function runLocalDrawPipeline(deps: LocalDrawDirectCommandDeps, ctx: LocalDrawPipelineContext): Promise<LocalDrawCommandResult> {
  const messages = deps.prompts.messages;
  const log = deps.log ?? ((m: string) => console.error(m));

  if (!deps.drawEnabled()) {
    return { text: messages["cmd_draw_disabled"] ?? "本地画图已关闭。" };
  }

  let comfyEndpoint: string;
  try {
    if (!deps.comfyUrl?.trim()) {
      return { text: messages["cmd_draw_unconfigured"] ?? "未配置本地画图服务。" };
    }
    comfyEndpoint = normalizeComfyUrl(deps.comfyUrl.trim());
  } catch (err) {
    log(`[fish] ${ctx.logLabel} invalid endpoint: ${err instanceof Error ? err.message : String(err)}`);
    return { text: messages["cmd_draw_unconfigured"] ?? "未配置本地画图服务。" };
  }

  const inFlight = deps.inFlightChats ?? defaultInFlightChats;
  if (inFlight.has(ctx.chatKey)) {
    return { text: messages["cmd_draw_busy"] ?? "当前已有画图任务进行中。" };
  }
  inFlight.add(ctx.chatKey);

  try {
    const plan = await ctx.plan();

    if (!deps.drawEnabled()) {
      return { text: messages["cmd_draw_disabled"] ?? "本地画图已关闭。" };
    }

    const exec = deps.drawExec ?? execGraph;
    const png = await runExclusive(async () => {
      if (!deps.drawEnabled()) throw new DrawDisabledBeforeSubmitError();
      const built = buildDrawGraph(plan.resolved, {
        ...(ctx.bypass?.bypass !== undefined ? { bypass: ctx.bypass.bypass } : {}),
        ...(ctx.bypass?.pbypass !== undefined ? { pbypass: ctx.bypass.pbypass } : {}),
        ...(ctx.bypass?.nbypass !== undefined ? { nbypass: ctx.bypass.nbypass } : {}),
      });
      const hasStageTracking = Boolean(
        deps.onStage && (built.stageNodes?.length || (built.stageMap && Object.keys(built.stageMap).length > 0)),
      );
      return await exec(comfyEndpoint, built.graph, {
        deadline: built.deadline,
        outputNode: built.outputNode,
        outputType: built.outputType,
        onSubmitted: () => {
          if (!deps.drawEnabled()) throw new DrawDisabledBeforeSubmitError();
          deps.onWorking?.(built.workingVariant);
        },
        ...(hasStageTracking ? {
          onStage: deps.onStage,
          ...(built.stageNodes?.length ? { stageNodes: built.stageNodes } : {}),
          ...(built.stageMap ? { stageMap: built.stageMap } : {}),
        } : {}),
        ...(plan.resolved.backend.extraModelFileFields
          ? { extraModelFileFields: plan.resolved.backend.extraModelFileFields }
          : {}),
        signal: deps.signal,
      });
    });

    if (deps.signal?.aborted) {
      return { text: messages["cmd_draw_comfy_failed"] ?? "出图已中断。" };
    }

    const dir = join(deps.mediaRoot, "gen");
    mkdirSync(dir, { recursive: true });
    const file = `${Date.now()}-${randomUUID()}.png`;
    writeFileSync(join(dir, file), png, { flag: "wx" });

    ctx.onSuccess?.();
    return { media: `gen/${file}` };
  } catch (err) {
    if (err instanceof DrawDisabledBeforeSubmitError) {
      return { text: messages["cmd_draw_disabled"] ?? "本地画图已关闭。" };
    }
    if (err instanceof ComfyBusy) {
      return { text: messages["cmd_draw_busy"] ?? "当前已有画图任务进行中。" };
    }
    if (err instanceof LocalDrawUnconfiguredError) {
      return { text: messages["cmd_draw_unconfigured"] ?? "未配置本地画图服务。" };
    }
    if (err instanceof LocalDrawLlmError) {
      log(`[fish] ${ctx.logLabel} llm failed (${err.code}): ${err.message}`);
      if (err.code === "unreachable") return { text: messages["cmd_draw_llm_unreachable"] ?? "本地画图模型不可达。" };
      if (err.code === "timeout") return { text: messages["cmd_draw_llm_timeout"] ?? "本地画图模型超时。" };
      if (err.code === "invalid_args") return { text: messages["cmd_draw_invalid_args"] ?? "本地画图模型未能生成合法参数。" };
      return { text: messages["cmd_draw_llm_unreachable"] ?? "本地画图模型调用失败。" };
    }
    log(`[fish] ${ctx.logLabel} comfy failed: ${err instanceof Error ? err.message : String(err)}`);
    return { text: messages["cmd_draw_comfy_failed"] ?? "本地 ComfyUI 出图失败。" };
  } finally {
    inFlight.delete(ctx.chatKey);
  }
}

export async function runLocalDrawCommand(
  deps: LocalDrawCommandDeps,
  ctx: { chatKey: string; sessionKey?: string; command: DrawCommand; bypass?: LocalDrawBypass | null },
): Promise<LocalDrawCommandResult> {
  const messages = deps.prompts.messages;
  const sessionKey = ctx.sessionKey ?? ctx.chatKey;

  if (ctx.command.kind === "usage") {
    return { text: messages["cmd_draw_usage"] ?? "用法：/draw <画面描述>；/draw reset 清空上下文" };
  }
  if (ctx.command.kind === "reset") {
    deps.store.reset(sessionKey);
    return { text: messages["cmd_draw_reset"] ?? "已清空当前会话的 /draw 画图上下文。" };
  }

  let plan: LocalDrawPlanResult | undefined;
  return runLocalDrawPipeline(deps, {
    chatKey: ctx.chatKey,
    logLabel: "/draw",
    bypass: ctx.bypass,
    plan: async () => {
      const llmEndpoint = normalizeLlmUrl(requireLlmUrl(deps));
      const planned = await planLocalDraw({
        chatKey: sessionKey,
        userText: ctx.command.text,
        llmUrl: llmEndpoint,
        prompts: deps.prompts,
        tagsCsv: deps.tagsCsv,
        drawBackend: deps.drawBackend,
        drawBackends: deps.drawBackends,
        store: deps.store,
        fetchImpl: deps.fetchImpl,
        signal: deps.signal,
      });
      plan = planned;
      return planned;
    },
    onSuccess: () => {
      // 仅在出图成功且 generation 未被并发 reset 推进时落库增量上下文
      if (plan) deps.store.append(sessionKey, { user: ctx.command.text, argsJson: plan.argsJson, at: Date.now() }, plan.generation);
    },
  });
}

function requireLlmUrl(deps: LocalDrawCommandDeps): string {
  const url = deps.localDrawLlmUrl?.trim();
  if (!url) throw new LocalDrawUnconfiguredError();
  return url;
}

/** /draw-direct（仅主人）：prompt 直给，neg 经 nbypass 追加在底模 negativeBaseline 之后（与全局 bypass.nstash 逗号合并）；无状态，不写 /draw 历史。 */
export async function runLocalDrawDirectCommand(
  deps: LocalDrawDirectCommandDeps,
  ctx: { chatKey: string; command: DrawDirectCommand; bypass?: LocalDrawBypass | null },
): Promise<LocalDrawCommandResult> {
  if (ctx.command.kind === "usage") {
    return { text: deps.prompts.messages["cmd_draw_direct_usage"] ?? "用法：/draw-direct pos: <正向提示词> [neg: <负向提示词>]" };
  }
  const stash = ctx.bypass?.nbypass?.trim() ?? "";
  const neg = ctx.command.neg?.trim() ?? "";
  const nbypass = [stash, neg].filter(Boolean).join(", ");
  return runLocalDrawPipeline(deps, {
    chatKey: ctx.chatKey,
    logLabel: "/draw-direct",
    bypass: ctx.bypass
      ? {
        ...(ctx.bypass.bypass !== undefined ? { bypass: ctx.bypass.bypass } : {}),
        ...(ctx.bypass.pbypass !== undefined ? { pbypass: ctx.bypass.pbypass } : {}),
        ...(nbypass ? { nbypass } : {}),
      }
      : (nbypass ? { nbypass } : null),
    plan: async () => {
      // header 非空才需要本地 LLM；未配 LLM 时与 /draw 一样回 unconfigured（header 为空则零延迟直出，不因未配 LLM 而拒绝）
      if (ctx.command.header && !deps.localDrawLlmUrl?.trim()) throw new LocalDrawUnconfiguredError();
      return planLocalDrawDirect(
        {
          header: ctx.command.header,
          llmUrl: deps.localDrawLlmUrl ?? "",
          prompts: deps.prompts,
          drawBackend: deps.drawBackend,
          drawBackends: deps.drawBackends,
          fetchImpl: deps.fetchImpl,
          signal: deps.signal,
        },
        { pos: ctx.command.pos },
      );
    },
  });
}
