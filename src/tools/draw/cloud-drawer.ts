/**
 * 云端专职画图规划器（models.drawer，锁定 Wan 2.7 + DeltaMix 3.8B V8 双轨管线）：
 *  - 走 pi-ai `streamSimple`（四大标准协议），agents/drawer/system.md + agents/drawer/tool.json（10 参数：双轨 + 角色卡 characters + 无卡角色 LoRA 兜底 character / clothes / shoes）；
 *  - 始终强绑定 anima3.8b-wan（忽略/剥离旧多模、画风 LoRA、RS 双人参数）；
 *  - 双轨强制校验：layout_prompt 必填 ≤2000 字（允许中文）、prompt 必填 ≤2000 字且纯英文硬闸；
 *  - 历史上下文以纯文本结构化块拼入当轮 user 消息（不伪造 AssistantMessage，保护前缀缓存）；
 *  - 无卡角色 LoRA 兜底按需召回只拼入当轮 user 消息（systemPrompt 保持静态，仅 {{characterCards}}），已落盘角色卡的角色传 character 时自纠改走 characters；
 *  - 严格按 stopReason 分流：error / aborted 立即抛、不自纠；上游错误正文绝不回显给主模型；
 *  - `ref` 白名单硬绑定：explicitRef 强覆写，否则只放行本会话历史 turn.genRef，杜绝路径编造；
 *  - 校验失败最多自纠 1 次，自纠消息保留原样 AssistantMessage + toolResult(isError: true)。
 */
import { renderTemplate, type PromptSet } from "../../prompt/index.ts";
import {
  buildCandidateChain,
  classifyFallbackError,
  runWithModelFallback,
  type FallbackErrorClassification,
  type ModelCircuitBreaker,
} from "../../model/fallback.ts";
import type { AssistantMessage, Models, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { getDrawBackend } from "./backends/registry.ts";
import type { DrawBackend } from "./backends/types.ts";
import {
  CardAssetError,
  formatCardCatalogForDrawer,
  loadAvailableCharacterCards,
  resolveCardBundle,
  type AvailableCardCatalog,
  type ResolvedCardBundle,
} from "./character-cards.ts";
import { assertPureEnglishTags, type LocalDrawSessionStore, type LocalDrawTurn } from "./local-llm.ts";
import { resolveDrawRequest, roleLoraTargetOf, type DrawArgs, type ResolvedDrawRequest } from "./prepare.ts";
import { normalizeKey, recallCharactersForQuery } from "../characters.ts";

export const MAIN_DRAW_BACKEND_ID = "anima3.8b-wan";
export const MAIN_DRAW_MODEL_KEY = "Wan + DeltaMix 3.8B V8";
export const MAIN_DRAW_MAX_PROMPT_LENGTH = 2000;

export type CloudDrawerErrorCode = "model_missing" | "invalid_args" | "upstream" | "aborted";

export class CloudDrawerError extends Error {
  readonly code: CloudDrawerErrorCode;
  readonly classification?: FallbackErrorClassification;
  constructor(code: CloudDrawerErrorCode, message: string, classification?: FallbackErrorClassification) {
    super(message);
    this.name = "CloudDrawerError";
    this.code = code;
    if (classification) this.classification = classification;
  }
}

export interface CloudDrawPlanResult {
  readonly args: DrawArgs;
  readonly resolved: ResolvedDrawRequest;
  readonly argsJson: string;
  readonly generation: number;
  readonly cardBundle?: ResolvedCardBundle;
}

/** `ref` 入参归一化：trim、去首尾方括号；空值归一为 undefined。 */
export function normalizeRefInput(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/^\[|\]$/g, "") ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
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
  fallbackModelRefs?: readonly { provider: string; modelId: string }[];
  circuit?: ModelCircuitBreaker;
  prompts: Pick<PromptSet, "drawer" | "drawerRetry" | "drawerToolSchema" | "messages">;
  drawBackend?: () => string;
  /** 主鱼 draw 工具使用的 ComfyUI workflow 管线（热配置 drawMainBackend）；缺省保持 anima3.8b-wan。 */
  drawMainBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  /** 可选：覆盖角色卡静态资产根目录（缺省 DRAW_CARDS_ROOT）。 */
  drawCardsRoot?: string;
  store: LocalDrawSessionStore;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 2;
/** drawer 允许输出的顶层键（10 参数：双轨 + 角色卡 characters + 无卡角色 LoRA 兜底 character / clothes / shoes）；旧多模 / RS 键一律剔除。 */
const KNOWN_KEYS = ["layout_prompt", "prompt", "ratio", "ref", "hd", "fast", "characters", "character", "clothes", "shoes"] as const;

type PlanMessage = AssistantMessage | ToolResultMessage | { role: "user"; content: string; timestamp: number };

/** 历史上下文以纯文本结构化块拼入当轮 user 消息（不伪造 AssistantMessage）；无卡角色 LoRA 兜底召回块（可选）置于模式说明之后、历史之前。 */
function buildUserContent(
  instruction: string,
  turns: readonly LocalDrawTurn[],
  reset: boolean,
  explicitRef: string | undefined,
  roleRecall?: string,
): string {
  let head = instruction.trim();
  if (reset) head += "\n\n（本次为全新画面：忽略历史上下文，完整重写）";
  if (explicitRef !== undefined) {
    head += "\n\n（上层已提供参考图，本次为改图模式：忽略 ratio；不要传 characters；不要照搬历史里旧文生图的设定，在 layout_prompt 写清基于参考图改什么、保留什么，在 prompt 写改后画面的 V8 质感描述，ref 必须原样填入给定的参考图路径）";
  }
  if (roleRecall) head += `\n\n${roleRecall}`;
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

/** 只保留 10 参数顶层键；characters 仅允许 string[] 并映射到 DrawArgs.cardCharacters；character 归一为非空字符串；非对象一律拒绝。 */
function pickKnownKeys(raw: unknown, messages: Record<string, string>): DrawArgs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("tool arguments must be a JSON object");
  const out: Record<string, unknown> = {};
  for (const key of KNOWN_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const val = (raw as Record<string, unknown>)[key];
    if (key === "characters") {
      if (val === undefined || val === null || (Array.isArray(val) && val.length === 0)) continue;
      if (!Array.isArray(val)) {
        throw new Error(messages["draw_card_characters_type"] ?? "draw_card_characters_type");
      }
      const trimmed: string[] = [];
      for (const item of val) {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error(messages["draw_card_characters_type"] ?? "draw_card_characters_type");
        }
        trimmed.push(item.trim());
      }
      out["cardCharacters"] = trimmed;
      continue;
    }
    if (key === "character") {
      if (val === undefined || val === null) continue;
      if (typeof val !== "string") {
        throw new Error(messages["draw_character_type"] ?? "draw_character_type");
      }
      const trimmed = val.trim();
      if (trimmed) out[key] = trimmed;
      continue;
    }
    if (key === "clothes" || key === "shoes") {
      if (val === undefined || val === null) continue;
      // 布尔以外的值留给 prepare.ts 抛 draw_clothes_type / draw_shoes_type
      out[key] = val;
      continue;
    }
    out[key] = val;
  }
  return out as DrawArgs;
}

/**
 * 无卡角色 LoRA 兜底按需召回：以 instruction + 历史 turns 的 user / argsJson 做查询，仅当命中 ≥1 个「无角色卡且在后端 LoRA 目标下可解析」的角色时返回紧凑段落。
 * 纯文本拼入当轮 user 消息，绝不进入 systemPrompt（保护前缀缓存）。
 */
function buildRoleRecallBlock(
  instruction: string,
  turns: readonly LocalDrawTurn[],
  activeBackend: DrawBackend | undefined,
  cardCatalog: AvailableCardCatalog | undefined,
  explicitRef: string | undefined,
): string | undefined {
  if (!activeBackend) return undefined;
  const loraTarget = roleLoraTargetOf(activeBackend);
  if (loraTarget.loraFamily !== "anima") return undefined;
  const excludeKeys = explicitRef === undefined && cardCatalog?.ready ? new Set(cardCatalog.byKey.keys()) : undefined;
  const queryText = [instruction, ...turns.flatMap((turn) => [turn.user, turn.argsJson])].join("\n");
  const recalled = recallCharactersForQuery(queryText, { excludeKeys, loraTarget });
  if (recalled.length === 0) return undefined;
  const lines = ["【可用角色 LoRA 兜底（无角色卡，仅单人可用）】", "以下是用户可能点名、已有本地 LoRA 但未制作角色卡的角色；仅单人画面时在 character 传入对应 key，prompt 仍需写清人物外貌："];
  for (const entry of recalled) {
    const aliases = entry.match.slice(0, 4).join("/");
    lines.push(`- ${entry.key} | ${entry.name}（别名：${aliases}）`);
  }
  return lines.join("\n");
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

/** 规划（带兜底与共享熔断）：校验失败只走同模型自纠 1 次；upstream/model_missing 切兜底。 */
export async function planCloudDraw(input: PlanCloudDrawInput): Promise<CloudDrawPlanResult> {
  if (input.signal?.aborted) {
    throw new CloudDrawerError("aborted", "drawer aborted");
  }
  const candidates = buildCandidateChain(input.modelRef, input.fallbackModelRefs ?? []);
  try {
    const { value } = await runWithModelFallback(
      {
        role: "drawer",
        candidates,
        circuit: input.circuit,
        signal: input.signal,
        label: "drawer",
        classifyError: (err) => {
          if (err instanceof CloudDrawerError) {
            if (err.code === "invalid_args" || err.code === "aborted") {
              return { failover: false, tripWeight: "none", kind: err.code === "aborted" ? "aborted" : "non_retryable" };
            }
            if (err.code === "model_missing") {
              return { failover: true, tripWeight: "none", kind: "unavailable" };
            }
            return err.classification ?? { failover: true, tripWeight: "normal", kind: "upstream" };
          }
          const detail = err instanceof Error ? err.message : String(err);
          return classifyFallbackError(detail, undefined, { aborted: Boolean(input.signal?.aborted) });
        },
      },
      (ref) => planCloudDrawWithModel(input, ref),
    );
    return value;
  } catch (err) {
    if (err instanceof CloudDrawerError) throw err;
    if (input.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new CloudDrawerError("aborted", "drawer aborted");
    }
    throw err;
  }
}

async function planCloudDrawWithModel(
  input: PlanCloudDrawInput,
  modelRef: { provider: string; modelId: string },
): Promise<CloudDrawPlanResult> {
  const model = input.models.getModel(modelRef.provider, modelRef.modelId);
  if (!model) throw new CloudDrawerError("model_missing", `drawer 模型未挂载：${modelRef.provider}/${modelRef.modelId}`);

  const snap = input.store.snapshot(input.sessionKey);
  const turns = input.reset ? [] : snap.turns;
  const explicitRef = normalizeRefInput(input.explicitRef);
  const backendId = input.drawMainBackend?.() ?? MAIN_DRAW_BACKEND_ID;
  const activeBackend = getDrawBackend(backendId, input.drawBackends);
  const supportsCards = activeBackend?.capabilities.characterCards === true;
  const cardCatalog = supportsCards && explicitRef === undefined ? loadAvailableCharacterCards(input.drawCardsRoot) : undefined;
  const characterCardsText = cardCatalog ? formatCardCatalogForDrawer(cardCatalog) : "当前未配置角色卡";
  const systemPrompt = renderTemplate(input.prompts.drawer, { characterCards: characterCardsText });
  const schema = input.prompts.drawerToolSchema;
  const drawTool: Tool = {
    name: "draw",
    description: typeof schema.description === "string" ? schema.description : "",
    parameters: (schema.parameters ?? {}) as Tool["parameters"],
  };
  const messages: PlanMessage[] = [{
    role: "user",
    content: buildUserContent(
      input.instruction,
      turns,
      input.reset === true,
      explicitRef,
      buildRoleRecallBlock(input.instruction, turns, activeBackend, cardCatalog, explicitRef),
    ),
    timestamp: Date.now(),
  }];

  let lastError = "";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const timeoutSignal = AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const mergedSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

    let message: AssistantMessage;
    try {
      message = await input.models.streamSimple(
        model,
        { systemPrompt, messages: messages as never, tools: [drawTool] },
        { signal: mergedSignal, reasoning: "low", maxTokens: 8192 },
      ).result();
    } catch (error) {
      if (input.signal?.aborted) throw new CloudDrawerError("aborted", "drawer aborted");
      if (timeoutSignal.aborted) {
        console.error("[fish] drawer request timed out");
        throw new CloudDrawerError("upstream", "drawer upstream timeout", classifyFallbackError("ETIMEDOUT: drawer request timeout"));
      }
      const rawDetail = error instanceof Error ? error.message : String(error);
      const status = typeof (error as { status?: unknown } | null)?.status === "number" ? (error as { status: number }).status : undefined;
      console.error("[fish] drawer request failed", rawDetail);
      throw new CloudDrawerError("upstream", "drawer upstream request failed", classifyFallbackError(rawDetail, status));
    }
    if (message.stopReason === "error") {
      // 上游错误正文只进日志，绝不回显给主模型
      const rawDetail = message.errorMessage ?? "";
      console.error(`[fish] drawer stopReason=error ${rawDetail}`.slice(0, 300));
      throw new CloudDrawerError("upstream", "drawer upstream error", classifyFallbackError(rawDetail));
    }
    if (input.signal?.aborted) {
      throw new CloudDrawerError("aborted", "drawer aborted");
    }
    if (timeoutSignal.aborted) {
      console.error("[fish] drawer request timed out");
      throw new CloudDrawerError("upstream", "drawer upstream timeout", classifyFallbackError("ETIMEDOUT: drawer request timeout"));
    }
    if (message.stopReason === "aborted") {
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
        const args = bindRef(pickKnownKeys(extracted.args, input.prompts.messages), explicitRef, turns);
        const layoutPrompt = typeof args.layout_prompt === "string" ? args.layout_prompt.trim() : "";
        if (!layoutPrompt || layoutPrompt.length > MAIN_DRAW_MAX_PROMPT_LENGTH) {
          throw new Error(input.prompts.messages["draw_layout_prompt"] ?? "draw_layout_prompt");
        }
        assertPureEnglishTags(args);
        // 已落盘角色卡的角色不得误降级为无卡 LoRA 兜底（d=0.75）：自纠改走 characters（角色卡 d=0.40 更还原）
        const cardKey = args.character !== undefined ? normalizeKey(args.character).replace(/ /g, "_") : undefined;
        if (
          explicitRef === undefined && cardKey !== undefined && cardCatalog?.ready && cardCatalog.byKey.has(cardKey)
        ) {
          throw new Error(renderTemplate(input.prompts.messages["draw_card_prefer_characters"] ?? "draw_card_prefer_characters", { key: cardKey }));
        }
        const resolved = resolveDrawRequest(args, {
          messages: input.prompts.messages,
          drawBackend: () => backendId,
          drawBackends: input.drawBackends,
          animaOnly: false,
          allowRef: true,
          maxPromptLength: MAIN_DRAW_MAX_PROMPT_LENGTH,
        });
        let cardBundle: ResolvedCardBundle | undefined;
        if (args.cardCharacters !== undefined) {
          if (!supportsCards) {
            throw new Error(input.prompts.messages["draw_card_unsupported"] ?? "draw_card_unsupported");
          }
          if (!cardCatalog || !cardCatalog.ready) {
            throw new Error(input.prompts.messages["draw_card_unavailable"] ?? "draw_card_unavailable");
          }
          cardBundle = resolveCardBundle(args.cardCharacters, cardCatalog);
        }
        // 写入增量历史的 argsJson 剥掉 ref，将 cardCharacters 还原为 schema 一致的 characters 键名，并保留 character / clothes / shoes
        const { ref: _ref, cardCharacters, ...restArgs } = args;
        const historyArgs = cardCharacters !== undefined ? { ...restArgs, characters: cardCharacters } : restArgs;
        return {
          args,
          resolved,
          argsJson: JSON.stringify(historyArgs),
          generation: snap.generation,
          ...(cardBundle ? { cardBundle } : {}),
        };
      } catch (error) {
        if (error instanceof CardAssetError) {
          throw new CloudDrawerError("invalid_args", error.message);
        }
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
