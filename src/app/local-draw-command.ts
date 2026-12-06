/** /draw 机械命令解析与执行器（主人与 DRAW_GROUPS 白名单群可用；本地轻量 LLM → Anima ComfyUI，出图直接返回 media）。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptSet } from "../prompt/index.ts";
import { ComfyBusy, comfyUrl as normalizeComfyUrl, execGraph, runExclusive, type DrawStage } from "../tools/draw/engine.ts";
import type { DrawBackend, DrawWorkingVariant } from "../tools/draw/backends/types.ts";
import {
  LocalDrawLlmError,
  LocalDrawSessionStore,
  localDrawLlmUrl as normalizeLlmUrl,
  planLocalDraw,
} from "../tools/draw/local-llm.ts";
import { buildDrawGraph } from "../tools/draw/prepare.ts";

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

/** 主人（MASTER_QQ）或 DRAW_GROUPS 白名单内的群成员才有权使用 /draw 机械命令。 */
export function drawCommandAllowed(
  userId: unknown,
  groupId: unknown,
  master: string,
  groups: readonly string[],
): boolean {
  if (master && String(userId ?? "") === master) return true;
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

export interface LocalDrawCommandDeps {
  mediaRoot: string;
  prompts: Pick<PromptSet, "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "messages">;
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

export interface LocalDrawBypass {
  readonly bypass?: string;
  readonly pbypass?: string;
  readonly nbypass?: string;
}

export async function runLocalDrawCommand(
  deps: LocalDrawCommandDeps,
  ctx: { chatKey: string; sessionKey?: string; command: DrawCommand; bypass?: LocalDrawBypass | null },
): Promise<LocalDrawCommandResult> {
  const messages = deps.prompts.messages;
  const log = deps.log ?? ((m: string) => console.error(m));
  const sessionKey = ctx.sessionKey ?? ctx.chatKey;

  if (ctx.command.kind === "usage") {
    return { text: messages["cmd_draw_usage"] ?? "用法：/draw <画面描述>；/draw reset 清空上下文" };
  }
  if (ctx.command.kind === "reset") {
    deps.store.reset(sessionKey);
    return { text: messages["cmd_draw_reset"] ?? "已清空当前会话的 /draw 画图上下文。" };
  }

  if (!deps.drawEnabled()) {
    return { text: messages["cmd_draw_disabled"] ?? "本地画图已关闭。" };
  }

  let comfyEndpoint: string;
  let llmEndpoint: string;
  try {
    if (!deps.comfyUrl?.trim() || !deps.localDrawLlmUrl?.trim()) {
      return { text: messages["cmd_draw_unconfigured"] ?? "未配置本地画图服务。" };
    }
    comfyEndpoint = normalizeComfyUrl(deps.comfyUrl.trim());
    llmEndpoint = normalizeLlmUrl(deps.localDrawLlmUrl.trim());
  } catch (err) {
    log(`[fish] /draw invalid endpoint: ${err instanceof Error ? err.message : String(err)}`);
    return { text: messages["cmd_draw_unconfigured"] ?? "未配置本地画图服务。" };
  }

  const inFlight = deps.inFlightChats ?? defaultInFlightChats;
  if (inFlight.has(ctx.chatKey)) {
    return { text: messages["cmd_draw_busy"] ?? "当前已有画图任务进行中。" };
  }
  inFlight.add(ctx.chatKey);

  try {
    const plan = await planLocalDraw({
      chatKey: sessionKey,
      userText: ctx.command.text,
      llmUrl: llmEndpoint,
      prompts: deps.prompts,
      drawBackend: deps.drawBackend,
      drawBackends: deps.drawBackends,
      store: deps.store,
      fetchImpl: deps.fetchImpl,
      signal: deps.signal,
    });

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

    // 仅在出图成功且 generation 未被并发 reset 推进时落库增量上下文
    deps.store.append(sessionKey, { user: ctx.command.text, argsJson: plan.argsJson, at: Date.now() }, plan.generation);

    return { media: `gen/${file}` };
  } catch (err) {
    if (err instanceof DrawDisabledBeforeSubmitError) {
      return { text: messages["cmd_draw_disabled"] ?? "本地画图已关闭。" };
    }
    if (err instanceof ComfyBusy) {
      return { text: messages["cmd_draw_busy"] ?? "当前已有画图任务进行中。" };
    }
    if (err instanceof LocalDrawLlmError) {
      log(`[fish] /draw llm failed (${err.code}): ${err.message}`);
      if (err.code === "unreachable") return { text: messages["cmd_draw_llm_unreachable"] ?? "本地画图模型不可达。" };
      if (err.code === "timeout") return { text: messages["cmd_draw_llm_timeout"] ?? "本地画图模型超时。" };
      if (err.code === "invalid_args") return { text: messages["cmd_draw_invalid_args"] ?? "本地画图模型未能生成合法参数。" };
      return { text: messages["cmd_draw_llm_unreachable"] ?? "本地画图模型调用失败。" };
    }
    log(`[fish] /draw comfy failed: ${err instanceof Error ? err.message : String(err)}`);
    return { text: messages["cmd_draw_comfy_failed"] ?? "本地 ComfyUI 出图失败。" };
  } finally {
    inFlight.delete(ctx.chatKey);
  }
}
