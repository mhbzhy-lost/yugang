/**
 * 云端专职画图规划器（models.drawer）：把主模型的自然语言 instruction 经云端模型规划为通过预检的全底模画图请求。
 *
 * 与 local-llm.ts（/draw 机械命令，本地轻量模型、仅 Anima）平行存在、互不替代：
 *  - 走 pi-ai `streamSimple`（四大标准协议），同一份 agents/drawer/system.md 系统提示 + agents/drawer/tool.json 工具 Schema；
 *  - 历史上下文以纯文本结构化块拼入当轮 user 消息（不伪造 AssistantMessage，保护前缀缓存）；
 *  - 严格按 stopReason 分流：error / aborted 立即抛、不自纠；上游错误正文绝不回显给主模型；
 *  - `ref` 白名单硬绑定：explicitRef 强覆写，否则只放行本会话历史 turn.genRef，杜绝路径编造；
 *  - 校验失败最多自纠 1 次，自纠消息保留原样 AssistantMessage + toolResult(isError: true)。
 *  - 不写 store（成功落盘后由调用方按 generation append），不碰 bypass。
 */
import { renderTemplate, type PromptSet } from "../../prompt/index.ts";
import type { AssistantMessage, Models, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { listCharacters } from "../characters.ts";
import { getDrawBackend } from "./backends/registry.ts";
import type { DrawBackend } from "./backends/types.ts";
import { assertPureDanbooruTags, assertPureEnglishTags, type LocalDrawSessionStore, type LocalDrawTurn } from "./local-llm.ts";
import { DRAW_MODEL_ALIASES, DRAW_MODELS, isTagOnlyDrawBackend, renderDrawModelGuideLines } from "./models.ts";
import { resolveDrawRequest, type DrawArgs, type ResolvedDrawRequest } from "./prepare.ts";

export type CloudDrawerErrorCode = "model_missing" | "invalid_args" | "upstream" | "aborted";

export class CloudDrawerError extends Error {
  readonly code: CloudDrawerErrorCode;
  constructor(code: CloudDrawerErrorCode, message: string) {
    super(message);
    this.name = "CloudDrawerError";
    this.code = code;
  }
}

export interface CloudDrawPlanResult {
  readonly args: DrawArgs;
  readonly resolved: ResolvedDrawRequest;
  readonly argsJson: string;
  readonly generation: number;
}

/** `ref` 入参归一化：trim、去首尾方括号；空值归一为 undefined。 */
export function normalizeRefInput(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/^\[|\]$/g, "") ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

const FAMILY_LABELS: Readonly<Record<string, string>> = { anima: "Anima 族", krea: "Krea2 族" };

/** 全底模目录（Anima 族 + Krea2 族）+ 角色/画风 LoRA 目录，供 renderTemplate 注入 agents/drawer/system.md；传入 modelGuides 时有专属指南的底模在条目正下方缩进附上正文。 */
export function buildFullDrawCatalogVars(
  drawBackends?: ReadonlyMap<string, DrawBackend>,
  modelGuides?: Readonly<Record<string, string>>,
): {
  models: string;
  characters: string;
  styles: string;
} {
  const modelLines: string[] = [];
  for (const spec of DRAW_MODELS.values()) {
    const backend = getDrawBackend(spec.backendId, drawBackends);
    if (!backend) continue;
    const caps: string[] = [FAMILY_LABELS[backend.loraFamily] ?? backend.loraFamily];
    if (isTagOnlyDrawBackend(spec.backendId)) caps.push("纯 Danbooru tag");
    caps.push(backend.capabilities.modes.multi ? "支持双人" : "不支持双人");
    caps.push(backend.capabilities.modes.ref ? "支持改图" : "不支持改图");
    caps.push(backend.capabilities.modes.fast ? "支持快速" : "不支持快速");
    caps.push(backend.capabilities.hd ? "支持高清" : "不支持高清");
    caps.push(backend.capabilities.styleModes.length > 0 ? "支持画风 LoRA" : "不支持画风 LoRA");
    const aliases = DRAW_MODEL_ALIASES[spec.key];
    const aliasPart = aliases?.length ? `别名：${aliases.join(" / ")}；` : "";
    modelLines.push(`- ${spec.key}（${aliasPart}${caps.join("、")}）`);
    modelLines.push(...renderDrawModelGuideLines(spec.key, modelGuides));
  }

  const all = listCharacters();
  const charLines: string[] = [];
  const styleLines: string[] = [];
  for (const entry of all) {
    const aliases = entry.match.slice(0, 4).join("/");
    if (entry.group === "style") {
      styleLines.push(`- ${entry.key} | ${entry.name}${aliases ? ` (${aliases})` : ""}`);
    } else {
      charLines.push(`- ${entry.key} | ${entry.name}${aliases ? ` (${aliases})` : ""}`);
    }
  }

  return {
    models: modelLines.join("\n") || "- DeltaMix 3.8B V8（默认）",
    characters: charLines.join("\n") || "（无）",
    styles: styleLines.join("\n") || "（无）",
  };
}

export interface PlanCloudDrawInput {
  sessionKey: string;
  instruction: string;
  /** 宿主已核验的参考图（inbound/… 或 gen/…）；给定时强覆写 drawer 的 ref。 */
  explicitRef?: string;
  /** 本次为全新画面：不带历史上下文（store 由调用方在成功后再 reset）。 */
  reset?: boolean;
  models: Models;
  modelRef: { provider: string; modelId: string };
  prompts: Pick<PromptSet, "drawer" | "drawerRetry" | "drawerToolSchema" | "messages"> &
    Partial<Pick<PromptSet, "drawModelGuides">>;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  store: LocalDrawSessionStore;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 2;
/** drawer 允许输出的顶层键（与 DrawArgs 一一对应）；其余键一律剔除。 */
const KNOWN_KEYS = ["prompt", "model", "style", "ratio", "hd", "fast", "ref", "character", "clothes", "shoes", "characters", "layout", "framing", "spacing", "placement"] as const;

type PlanMessage = AssistantMessage | ToolResultMessage | { role: "user"; content: string; timestamp: number };

/** 历史上下文以纯文本结构化块拼入当轮 user 消息（不伪造 AssistantMessage）。 */
function buildUserContent(instruction: string, turns: readonly LocalDrawTurn[], reset: boolean, explicitRef: string | undefined): string {
  let head = instruction.trim();
  if (reset) head += "\n\n（本次为全新画面：忽略历史上下文，完整重写）";
  if (explicitRef !== undefined) {
    head += "\n\n（上层已提供参考图，本次为改图模式：按单管线改图规划，不要传 characters，忽略 ratio；不要照搬历史里旧文生图的设定，只写清在参考图基础上改什么、保留什么，ref 必须原样填入给定的参考图路径）";
  }
  if (reset || turns.length === 0) return head;
  const lines = turns.map((turn, index) => {
    const ref = turn.genRef ? `，出图路径 ${turn.genRef}` : "";
    return `第 ${index + 1} 轮\n用户：${turn.user}\ndraw 参数：${turn.argsJson}${ref}`;
  });
  return `${head}\n\n【历史上下文】以下是本会话此前的画图轮次，仅用于增量精调或引用出图路径：\n${lines.join("\n\n")}`;
}

function extractToolArgs(message: AssistantMessage): { ok: true; args: unknown; callId?: string } | { ok: false; error: string } {
  const call = message.content.find((b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall" && b.name === "draw");
  if (call) {
    if (call.argumentsError) return { ok: false, error: `draw tool arguments invalid: ${call.argumentsError.slice(0, 300)}` };
    return { ok: true, args: call.arguments, ...(call.id ? { callId: call.id } : {}) };
  }
  const text = message.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!text) return { ok: false, error: "missing draw tool call" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  try {
    return { ok: true, args: JSON.parse(candidate) as unknown };
  } catch {
    return { ok: false, error: "tool arguments is not valid JSON" };
  }
}

/** 只保留 DrawArgs 已知的顶层键；非对象一律拒绝。 */
function pickKnownKeys(raw: unknown): DrawArgs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("tool arguments must be a JSON object");
  const out: Record<string, unknown> = {};
  for (const key of KNOWN_KEYS) {
    if (Object.hasOwn(raw, key)) out[key] = (raw as Record<string, unknown>)[key];
  }
  return out as DrawArgs;
}

/** ref 归一化与白名单硬绑定：explicitRef 强覆写；否则只放行本会话历史 turn.genRef。 */
function bindRef(args: DrawArgs, explicitRef: string | undefined, turns: readonly LocalDrawTurn[]): DrawArgs {
  if (explicitRef !== undefined) return { ...args, ref: explicitRef };
  if (args.ref === undefined) return args;
  const ref = normalizeRefInput(args.ref);
  if (ref === undefined) {
    const { ref: _dropped, ...rest } = args;
    return rest as DrawArgs;
  }
  const allowed = new Set<string>();
  for (const turn of turns) {
    const genRef = normalizeRefInput(turn.genRef);
    if (genRef) allowed.add(genRef);
  }
  if (!allowed.has(ref)) {
    throw new Error(`ref 不在白名单内：只能引用历史上下文里给出的 gen/… 出图路径，否则不要填 ref（收到 ${ref}）`);
  }
  return { ...args, ref };
}

/** 规划：校验失败最多自纠 1 次；stopReason error / aborted 立即抛、不自纠；成功不写 store。 */
export async function planCloudDraw(input: PlanCloudDrawInput): Promise<CloudDrawPlanResult> {
  const model = input.models.getModel(input.modelRef.provider, input.modelRef.modelId);
  if (!model) throw new CloudDrawerError("model_missing", `drawer 模型未挂载：${input.modelRef.provider}/${input.modelRef.modelId}`);

  const snap = input.store.snapshot(input.sessionKey);
  const turns = input.reset ? [] : snap.turns;
  const systemPrompt = renderTemplate(
    input.prompts.drawer,
    buildFullDrawCatalogVars(input.drawBackends, input.prompts.drawModelGuides),
  );
  const schema = input.prompts.drawerToolSchema;
  const drawTool: Tool = {
    name: "draw",
    description: typeof schema.description === "string" ? schema.description : "",
    parameters: (schema.parameters ?? {}) as Tool["parameters"],
  };
  const explicitRef = normalizeRefInput(input.explicitRef);
  const messages: PlanMessage[] = [{ role: "user", content: buildUserContent(input.instruction, turns, input.reset === true, explicitRef), timestamp: Date.now() }];

  let lastError = "";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const signals = [AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)];
    if (input.signal) signals.push(input.signal);
    const mergedSignal = AbortSignal.any(signals);

    let message: AssistantMessage;
    try {
      message = await input.models.streamSimple(
        model,
        { systemPrompt, messages: messages as never, tools: [drawTool] },
        // maxTokens 8192：Gemini reasoning:"low" 的 thinkingBudget 会先吃掉约 2048，再留足复杂双人构图输出余量
        { signal: mergedSignal, reasoning: "low", maxTokens: 8192 },
      ).result();
    } catch (error) {
      if (input.signal?.aborted || mergedSignal.aborted) throw new CloudDrawerError("aborted", "drawer aborted");
      console.error("[fish] drawer request failed", error instanceof Error ? error.message : error);
      throw new CloudDrawerError("upstream", "drawer upstream request failed");
    }
    if (message.stopReason === "error") {
      // 上游错误正文只进日志，绝不回显给主模型
      console.error(`[fish] drawer stopReason=error ${message.errorMessage ?? ""}`.slice(0, 300));
      throw new CloudDrawerError("upstream", "drawer upstream error");
    }
    if (message.stopReason === "aborted" || input.signal?.aborted || mergedSignal.aborted) {
      throw new CloudDrawerError("aborted", "drawer aborted");
    }
    if (message.stopReason === "length") {
      // 截断：原样长消息再跑一次只会再被截断，直接报错不二次调用
      throw new CloudDrawerError("invalid_args", "drawer response truncated (length)");
    }

    const extracted = extractToolArgs(message);
    if (!extracted.ok) {
      lastError = extracted.error;
    } else {
      try {
        const args = bindRef(assertKnown(pickKnownKeys(extracted.args)), explicitRef, turns);
        assertPureEnglishTags(args);
        const resolved = resolveDrawRequest(args, {
          messages: input.prompts.messages,
          drawBackend: input.drawBackend,
          drawBackends: input.drawBackends,
          animaOnly: false,
          allowRef: true,
        });
        if (isTagOnlyDrawBackend(resolved.backend.id)) assertPureDanbooruTags(args);
        // 写入增量历史的 argsJson 剥掉 ref：只留画面内容/底模/角色等设定，避免 inbound/… 混入历史
        // 被下一轮只认 genRef 的 bindRef 拒绝
        const { ref: _ref, ...historyArgs } = args;
        return { args, resolved, argsJson: JSON.stringify(historyArgs), generation: snap.generation };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (attempt === MAX_ATTEMPTS - 1) break;

    // 自纠：保留原样 AssistantMessage + toolResult(isError: true)；纯文本路径没有 callId 时退化为 user 消息
    messages.push(message);
    const retryPrompt = renderTemplate(input.prompts.drawerRetry, { error: lastError });
    if (extracted.ok && extracted.callId) {
      messages.push({
        role: "toolResult",
        toolCallId: extracted.callId,
        toolName: "draw",
        content: [{ type: "text", text: retryPrompt }],
        isError: true,
        timestamp: Date.now(),
      } as ToolResultMessage);
    } else {
      messages.push({ role: "user", content: retryPrompt, timestamp: Date.now() });
    }
  }

  throw new CloudDrawerError("invalid_args", lastError || "invalid draw arguments");
}

function assertKnown(args: DrawArgs): DrawArgs {
  return args;
}
